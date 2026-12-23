// Telegram community bot (David, Dec 13 2026): posts fight news to the community group and answers points and
// leaderboard lookups.
//
// Announcements (to TELEGRAM_CHAT_ID, optional TELEGRAM_THREAD_ID for a forum topic), all from the keeper's fight watch
// (keeper/watch.js: the Rounds contract's own events, so no extra Base reads except one getFight per result):
//   - wagers on a fight (bets landing within TELEGRAM_BATCH_S, default 20s, go in one post; the first post for a fight
//     carries its fight card image),
//   - KO / TKO stoppages,
//   - results (winner, pot, a link to the replay, the winner's dance GIF),
//   - new matchups added to the card (TELEGRAM_CARDS=off to skip).
// Commands (any chat, also DMs): /fights, /points [0xwallet], /link 0xwallet, /unlink, /leaders, /backers, /chatid, /help.
// Wallet balances are public, so /points takes any address; /link remembers one per Telegram user (no signature: it
// only saves typing, it proves nothing and earns nothing).
//
// Flair rule (David, Dec 3 2026): this must never touch fights, bets or the keeper. Every Telegram call and every
// listener is wrapped; a failure is logged and dropped. Off unless TELEGRAM_BOT_TOKEN is set.
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const T = {
  BACKED: ethers.id('Backed(uint256,address,uint8,uint256,uint256)'),
  STOPPAGE: ethers.id('Stoppage(uint256,uint8,uint8,uint8,uint8)'),
  CARD_ADDED: ethers.id('CardAdded(uint256,address,address,bytes8,bytes8,uint8,uint64)'),
};
const COIN = ethers.AbiCoder.defaultAbiCoder();
const b8 = (h) => { try { return ethers.toUtf8String(ethers.getBytes(h)).replace(/\0+$/, ''); } catch (e) { return '?'; } };

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usd = (n) => '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, '');
const num = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const short = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '?');
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || '');
const cardOf = (id) => Number(BigInt(id) >> 64n);
const idxOf = (id) => Number(BigInt(id) & ((1n << 64n) - 1n));
const KIND = { 1: 'KO', 2: 'TKO', 3: 'ONE-HIT KO' };

function inMins(s) {
  if (s <= 0) return 'now';
  if (s < 60) return `in ${Math.round(s)}s`;
  return `in ${Math.round(s / 60)}m`;
}

/** The bot. Everything it needs is passed in so tests can fake Telegram, the fight watch and the data modules. */
function createBot(o) {
  const token = o.token, chatId = o.chatId, threadId = o.threadId || null;
  const site = String(o.site || 'https://www.tkombat.com').replace(/\/$/, '');
  const rounds = String(o.rounds || '').toLowerCase();
  const tag = rounds.slice(2, 8);
  const log = o.log || console.log;
  const fetchFn = o.fetch || globalThis.fetch;
  const batchMs = o.batchMs ?? 20000, gapMs = o.gapMs ?? 1500;
  const getWatch = o.getWatch || (() => null), getBoard = o.getBoard || (() => null), getBook = o.getBook || (() => null);
  const testers = o.testers || (() => require('./testers')), leaderboard = o.leaderboard || (() => require('./leaderboard'));
  const house = new Set((o.house || []).map((a) => a.toLowerCase()));
  const announceCards = o.announceCards !== false;
  const file = o.file || null;
  const fightUrl = (id) => `${site}/fight/${tag}/${cardOf(id)}/${idxOf(id)}`;

  let state = { links: {}, announced: {} };
  try { if (file) state = { ...state, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) { /* first run */ }
  state.links ||= {}; state.announced ||= {};
  let saveT = null;
  const save = () => {
    if (!file || saveT) return;
    saveT = setTimeout(() => {
      saveT = null;
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(state)); fs.renameSync(file + '.tmp', file); } catch (e) { log('[telegram] save failed:', e.message); }
    }, 1000);
    if (saveT.unref) saveT.unref();
  };
  const seen = (k) => {
    if (state.announced[k]) return true;
    state.announced[k] = Date.now();
    const ks = Object.keys(state.announced);
    if (ks.length > 600) for (const x of ks.sort((a, b) => state.announced[a] - state.announced[b]).slice(0, 300)) delete state.announced[x];
    save();
    return false;
  };

  // ---- Telegram API ----
  let stopped = false;
  const stats = { sent: 0, failed: 0, dropped: 0, commands: 0, lastError: null, polling: false, watching: false };
  async function call(method, params, timeoutMs = 15000) {
    const r = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({ ok: false, description: 'HTTP ' + r.status }));
    if (!j.ok) { const e = new Error(j.description || 'telegram error'); e.code = j.error_code; e.retryAfter = j.parameters && j.parameters.retry_after; throw e; }
    return j.result;
  }

  // One outgoing queue for the group, spaced out (Telegram allows ~20 posts a minute in a group).
  const queue = [];
  let sending = false;
  function post(chat, text, extra = {}) {
    if (stopped || !chat) return;
    if (queue.length >= 40) { queue.shift(); stats.dropped++; }
    queue.push({ chat, text, extra });
    pump();
  }
  async function pump() {
    if (sending) return;
    sending = true;
    try {
      while (queue.length && !stopped) {
        const m = queue.shift();
        await deliver(m);
        await new Promise((r) => { const t = setTimeout(r, gapMs); if (t.unref) t.unref(); });
      }
    } finally { sending = false; }
  }
  async function deliver({ chat, text, extra }) {
    const base = { chat_id: chat, parse_mode: 'HTML', ...(chat === chatId && threadId ? { message_thread_id: Number(threadId) } : {}), ...(extra.reply ? { reply_to_message_id: extra.reply } : {}) };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (extra.photo) await call('sendPhoto', { ...base, photo: extra.photo, caption: text });
        else if (extra.gif) await call('sendAnimation', { ...base, animation: extra.gif, caption: text });
        else await call('sendMessage', { ...base, text, link_preview_options: { is_disabled: true } });
        stats.sent++;
        return;
      } catch (e) {
        stats.lastError = e.message;
        if (e.retryAfter && attempt === 0) { await new Promise((r) => setTimeout(r, Math.min(30, e.retryAfter) * 1000)); continue; }
        if ((extra.photo || extra.gif) && attempt === 0) { extra = { reply: extra.reply }; continue; } // image failed: send the words alone
        stats.failed++;
        log('[telegram] send failed:', e.message);
        return;
      }
    }
  }
  const announce = (text, extra) => post(chatId, text, extra);

  // ---- names and fight details ----
  async function names(card) {
    try {
      const B = getBook();
      const k = B && (await B.all())[card];
      if (k) return { A: k.A, B: k.B, bo: k.bo };
    } catch (e) { /* fall through */ }
    return { A: 'Red', B: 'Blue', bo: 0 };
  }
  async function fight(id) {
    const W = getWatch();
    const w = W && W.staked().find((x) => x.id === BigInt(id));
    if (w) return w.f;
    const Bd = getBoard();
    if (!Bd) return null;
    const m = await Bd.fights([BigInt(id).toString()], { maxAgeMs: 5000 });
    return m.get(BigInt(id).toString()) || null;
  }
  const nowS = () => { const W = getWatch(); return W ? W.now() : Date.now() / 1000; };

  // ---- announcements ----
  const pending = new Map(); // fight id string -> { bets: [], t }
  function onBacked(l) {
    const id = BigInt(l.topics[1]), who = ethers.getAddress('0x' + l.topics[2].slice(26)).toLowerCase();
    const [side, amount] = COIN.decode(['uint8', 'uint256', 'uint256'], l.data);
    const k = id.toString(), logKey = `b:${l.transactionHash}:${l.index ?? l.logIndex}`;
    if (l.transactionHash && seen(logKey)) return;
    let p = pending.get(k);
    if (!p) {
      p = { bets: [], t: setTimeout(() => flushBets(id).catch((e) => log('[telegram] wager post failed:', e.message)), batchMs) };
      if (p.t.unref) p.t.unref();
      pending.set(k, p);
    }
    p.bets.push({ who, side: Number(side), amt: Number(amount) / 1e6 });
  }
  async function flushBets(id) {
    const k = id.toString(), p = pending.get(k);
    pending.delete(k);
    if (!p || !p.bets.length) return;
    const n = await names(cardOf(id));
    const f = await fight(id).catch(() => null);
    const lines = p.bets.map((b) => `💵 ${usd(b.amt)} on <b>${esc(b.side === 1 ? n.A : n.B)}</b> · ${house.has(b.who) ? 'house' : short(b.who)}`);
    let tail = '';
    if (f) {
      const a = Number(f.amtA) / 1e6, bb = Number(f.amtB) / 1e6, bell = Number(f.bell), dt = bell - nowS();
      tail = `\nPot ${usd(a + bb)} · ${esc(n.A)} ${usd(a)} / ${esc(n.B)} ${usd(bb)}`;
      tail += Number(f.round) === 0 && dt > 0 ? ` · bell ${inMins(dt)}` : ` · round ${Number(f.round) + 1}`;
      if (a === 0 || bb === 0) tail += `\nOne side is empty: back ${esc(a === 0 ? n.A : n.B)} for the whole pot.`;
    }
    const first = !seen('f:' + k);
    const text = `🥊 <b>${esc(n.A)} vs ${esc(n.B)}</b> · fight #${idxOf(id)}\n${lines.join('\n')}${tail}\n<a href="${fightUrl(id)}">Watch and bet</a>`;
    announce(text, first ? { photo: `${site}/og/fight/${tag}/${cardOf(id)}/${idxOf(id)}.png` } : {});
  }
  async function onStoppage(l) {
    const id = BigInt(l.topics[1]);
    const [round, kind, second, loser] = COIN.decode(['uint8', 'uint8', 'uint8', 'uint8'], l.data).map(Number);
    if (seen('s:' + id)) return;
    const n = await names(cardOf(id));
    const lose = loser === 1 ? n.A : n.B, win = loser === 1 ? n.B : n.A;
    announce(`💥 <b>${KIND[kind] || 'STOPPAGE'}!</b> ${esc(win)} drops ${esc(lose)} in round ${round + 1} (${second}s in)\n<a href="${fightUrl(id)}">See the fight</a>`);
  }
  async function onSettled(id) {
    const k = id.toString();
    if (state.announced['r:' + k]) return;
    await new Promise((r) => { const t = setTimeout(r, o.settleWaitMs ?? 3000); if (t.unref) t.unref(); }); // let the watch re-read it
    const f = await fight(id);
    if (!f || Number(f.result) === 0 || seen('r:' + k)) return;
    const n = await names(cardOf(id));
    const a = Number(f.amtA) / 1e6, b = Number(f.amtB) / 1e6, res = Number(f.result);
    let text;
    if (res === 3) text = `🤝 <b>${esc(n.A)} vs ${esc(n.B)}</b> · fight #${idxOf(id)} ended with no winner. ${usd(a + b)} goes back to the backers.`;
    else {
      const win = res === 1 ? n.A : n.B, lose = res === 1 ? n.B : n.A, ws = res === 1 ? a : b;
      const how = f.ko ? 'by KO' : `on rounds ${Number(f.winsA)}-${Number(f.winsB)}`.replace(/(\d)-(\d)/, (m, x, y) => (res === 1 ? `${x}-${y}` : `${y}-${x}`));
      text = `🏆 <b>${esc(win)}</b> beats ${esc(lose)} ${how} · fight #${idxOf(id)}\n` +
        (ws > 0 && ws < a + b ? `Backers of ${esc(win)} split the ${usd(a + b)} pot (about ${((a + b) * 0.95 / ws).toFixed(2)}x before fee rounding). Claim on the site.` :
          ws > 0 ? `Only ${esc(win)} had backers: they get their ${usd(ws)} back.` : `Nobody backed ${esc(win)}: refunds go out automatically.`) +
        `\n<a href="${fightUrl(id)}?replay">Watch the replay</a>`;
    }
    announce(text, res === 3 ? {} : { gif: `${site}/og/fight/${tag}/${cardOf(id)}/${idxOf(id)}.gif` });
  }
  function onCardAdded(l) {
    if (!announceCards) return;
    const card = Number(BigInt(l.topics[1]));
    if (seen('c:' + card)) return;
    const [, , tA, tB, bo] = COIN.decode(['address', 'address', 'bytes8', 'bytes8', 'uint8', 'uint64'], l.data);
    announce(`🆕 New matchup on the card: <b>${esc(b8(tA))} vs ${esc(b8(tB))}</b> (${Number(bo) === 1 ? 'one round wildcard' : `best of ${Number(bo)}`})\n<a href="${site}/">Pick a side</a>`);
  }
  function onWatch(kind, info) {
    try {
      if (kind === 'settled') return void onSettled(info.id).catch((e) => log('[telegram] result post failed:', e.message));
      if (kind !== 'log' || !info || !info.log || info.log.removed) return;
      const l = info.log, t0 = l.topics && l.topics[0];
      if (l.address && rounds && l.address.toLowerCase() !== rounds) return;
      if (t0 === T.BACKED) onBacked(l);
      else if (t0 === T.STOPPAGE) onStoppage(l).catch((e) => log('[telegram] stoppage post failed:', e.message));
      else if (t0 === T.CARD_ADDED) onCardAdded(l);
    } catch (e) { log('[telegram] event skipped:', e.message); }
  }

  // points bets on real fights (points.js): one post per fight once its points bets are paid
  const ptsPending = new Map();
  function onPointsSettled(b) {
    try {
      if (!b || b.id == null || Number(b.result) === 3) return;
      const k = String(b.id);
      let p = ptsPending.get(k);
      if (!p) {
        p = { id: BigInt(b.id), result: Number(b.result), winners: 0, players: 0, paid: 0, t: setTimeout(() => flushPoints(k).catch((e) => log('[telegram] points post failed:', e.message)), o.pointsWaitMs ?? 8000) };
        if (p.t.unref) p.t.unref();
        ptsPending.set(k, p);
      }
      p.players++;
      if (Number(b.paid) > 0) { p.winners++; p.paid += Number(b.paid); }
    } catch (e) { /* flair */ }
  }
  async function flushPoints(k) {
    const p = ptsPending.get(k);
    ptsPending.delete(k);
    if (!p || !p.winners || seen('p:' + k)) return;
    const n = await names(cardOf(p.id));
    announce(`🎯 ${num(p.winners)} of ${num(p.players)} points players called it on <b>${esc(p.result === 1 ? n.A : n.B)}</b> and collected ${num(p.paid)} pts · fight #${idxOf(p.id)}`);
  }

  // ---- commands ----
  function pointsText(addr) {
    const s = testers().publicStats(addr);
    const ad = s.airdrop || {};
    const all = (() => { try { return leaderboard().stats().get(addr) || null; } catch (e) { return null; } })();
    const out = [`🥊 <b>${short(addr)}</b>`];
    if (s.pts != null) out.push(`Points: <b>${num(s.pts)}</b>`);
    out.push(`Airdrop score: <b>${num(ad.score)}</b>`);
    out.push(`Points volume: ${num(ad.ptsWagered)} wagered + ${num(ad.ptsWon)} won${ad.ptsCap ? ` (counts up to ${num(ad.ptsCap)})` : ''}`);
    if (s.fights) out.push(`Points fights: ${num(s.fights)} · wins ${num(s.wins)} · KOs ${num(s.kos)}`);
    out.push(`USDC that counts: ${usd(ad.usdcWagered || 0)} wagered · ${usd(ad.usdcWon || 0)} won · ${num(ad.usdcFights)} fights`);
    if (all && all.bets) out.push(`All USDC bets: ${num(all.bets)} (${usd(all.wagered)})`);
    if (s.refs) out.push(`Referrals: ${num(s.refs)}`);
    out.push(`<a href="${site}/wagers.html?addr=${addr}">My wagers</a>`);
    return out.join('\n');
  }
  // the same top 10 as /api/tester/board, asked of testers.js in-process (its ranking stays in one place)
  function boardRows() {
    let out = null;
    const json = (res, code, body) => { if (code === 200) out = body; };
    const req = { method: 'GET', headers: { 'x-forwarded-for': 'telegram-bot' }, socket: {} };
    testers().handle(req, {}, new URL('http://local/api/tester/board'), json);
    return (out && out.rows) || [];
  }
  function leadersText() {
    const rows = boardRows();
    if (!rows.length) return 'No airdrop standings yet. Sign in on the site and play a fight to get on the board.';
    return ['🏅 <b>Airdrop leaderboard</b> (points volume + USDC volume)', ...rows.map((r, i) => `${i + 1}. ${short(r.addr)} · ${num(r.airdrop.score)}${r.pts != null ? ` · ${num(r.pts)} pts` : ''}`),
      `<a href="${site}/">Play on Ticker Kombat</a>`].join('\n');
  }
  function backersText() {
    const b = leaderboard().board(10);
    if (!b.rows.length) return b.error ? 'The USDC leaderboard is still loading. Try again in a minute.' : 'No USDC bets yet.';
    return ['💰 <b>Top USDC backers</b>', ...b.rows.map((r, i) => `${i + 1}. ${short(r.addr)} · ${usd(r.wagered)} wagered · ${usd(r.collected)} collected · ${num(r.bets)} bets`)].join('\n');
  }
  async function fightsText() {
    const Bd = getBoard();
    const snap = Bd && (Bd.peek() || await Bd.read({ maxAgeMs: 10000 }));
    if (!snap || !snap.cards.length) return 'No live fights right now. Check the site: ' + site;
    const now = snap.now || nowS();
    const out = ['🥊 <b>Live card</b>'];
    for (const k of snap.cards) {
      if (!k.status) continue;
      const a = Number(k.status.wA) / 1e6, b = Number(k.status.wB) / 1e6, dt = k.status.bell - now;
      const when = dt > 0 ? `bell ${inMins(dt)}` : 'fighting now';
      out.push(`• <a href="${site}/fight/${tag}/${k.i}">${esc(k.A)} vs ${esc(k.B)}</a> · ${when}${a + b > 0 ? ` · pot ${usd(a + b)}` : ''}${k.status.open ? ' · betting open' : ''}`);
    }
    return out.join('\n');
  }
  const HELP = ['<b>Ticker Kombat bot</b>', 'Tokenized stocks fight on Base, round by round, on live onchain prices.',
    '/fights · the live card', '/points 0xwallet · points and airdrop standing', '/link 0xwallet · remember your wallet so /points works alone',
    '/unlink · forget it', '/leaders · airdrop leaderboard', '/backers · top USDC backers', `Play: ${site}`].join('\n');

  const lastCmd = new Map();
  async function onCommand(msg) {
    const text = String(msg.text || '').trim();
    const m = /^\/([a-z_]+)(?:@\w+)?(?:\s+(.*))?$/i.exec(text);
    if (!m) return;
    const cmd = m[1].toLowerCase(), arg = (m[2] || '').trim(), user = String(msg.from && msg.from.id || ''), chat = msg.chat.id;
    const t = Date.now();
    if (t - (lastCmd.get(user) || 0) < 2000) return;
    lastCmd.set(user, t);
    if (lastCmd.size > 5000) lastCmd.clear();
    stats.commands++;
    const reply = (s) => post(chat, s, { reply: msg.message_id });
    try {
      if (cmd === 'start' || cmd === 'help') return reply(HELP);
      if (cmd === 'chatid') return reply(`This chat's id: <code>${chat}</code>${msg.message_thread_id ? `\nTopic id: <code>${msg.message_thread_id}</code>` : ''}`);
      if (cmd === 'fights') return reply(await fightsText());
      if (cmd === 'leaders' || cmd === 'leaderboard' || cmd === 'top') return reply(leadersText());
      if (cmd === 'backers') return reply(backersText());
      if (cmd === 'link') {
        if (!isAddr(arg)) return reply('Send it like this: /link 0xYourWallet');
        state.links[user] = arg.toLowerCase(); save();
        return reply(`Linked ${short(arg)}. Now /points shows it. (This only saves typing; anyone can look up any wallet.)`);
      }
      if (cmd === 'unlink') { delete state.links[user]; save(); return reply('Done, no wallet linked.'); }
      if (cmd === 'points' || cmd === 'me' || cmd === 'stats') {
        const addr = isAddr(arg) ? arg.toLowerCase() : state.links[user];
        if (!addr) return reply('Send /points 0xYourWallet, or /link 0xYourWallet once and then just /points.');
        return reply(pointsText(addr));
      }
    } catch (e) {
      log('[telegram] command failed:', cmd, e.message);
      return reply('Something went wrong looking that up. Try again in a minute.');
    }
  }

  // ---- long polling (no webhook to set up) ----
  let offset = 0;
  async function poll() {
    let backoff = 1000;
    stats.polling = true;
    while (!stopped) {
      try {
        const ups = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, 35000);
        backoff = 1000;
        for (const u of ups) {
          offset = Math.max(offset, u.update_id + 1);
          if (u.message && u.message.text && u.message.text.startsWith('/')) await onCommand(u.message);
        }
      } catch (e) {
        if (stopped) break;
        stats.lastError = e.message;
        if (e.code !== 409) log('[telegram] polling:', e.message); // 409: another instance is polling (a deploy overlap)
        await new Promise((r) => { const t = setTimeout(r, backoff); if (t.unref) t.unref(); });
        backoff = Math.min(60000, backoff * 2);
      }
    }
    stats.polling = false;
  }

  // ---- attach to the fight watch (the keeper creates it, maybe after us) ----
  let unsub = null, unsubPts = null, attachT = null;
  function attach() {
    if (stopped || unsub) return;
    try {
      const W = getWatch();
      if (W) {
        unsub = W.on(onWatch); stats.watching = true; log('[telegram] announcing fights from the keeper\'s fight watch');
        try { const P = o.points ? o.points() : require('./points'); if (P && P.onSettled) unsubPts = P.onSettled(onPointsSettled); } catch (e) { /* no server points ledger yet */ }
        return;
      }
    } catch (e) { log('[telegram] watch attach failed:', e.message); }
    attachT = setTimeout(attach, 10000);
    if (attachT.unref) attachT.unref();
  }

  return {
    start({ commands = true } = {}) {
      if (chatId) attach();
      if (commands) {
        poll().catch((e) => log('[telegram] polling stopped:', e.message));
        call('setMyCommands', { commands: [['fights', 'The live card'], ['points', 'Points and airdrop standing: /points 0xwallet'], ['link', 'Remember your wallet'],
          ['leaders', 'Airdrop leaderboard'], ['backers', 'Top USDC backers'], ['help', 'What this bot does']].map(([command, description]) => ({ command, description }))
        }).catch(() => {});
      }
      log(`[telegram] bot on${chatId ? '' : ' (commands only: set TELEGRAM_CHAT_ID for announcements)'}`);
    },
    stop() { stopped = true; clearTimeout(attachT); if (unsub) unsub(); if (unsubPts) unsubPts(); for (const p of ptsPending.values()) clearTimeout(p.t); for (const p of pending.values()) clearTimeout(p.t); pending.clear(); },
    status: () => ({ on: true, announcing: !!chatId, ...stats, queued: queue.length, links: Object.keys(state.links).length }),
    // for tests
    _onWatch: onWatch, _onCommand: onCommand, _flushBets: flushBets, _onSettled: onSettled, _onPointsSettled: onPointsSettled, _idle: () => !sending && !queue.length,
  };
}

let bot = null;
/** Starts the bot from env (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TELEGRAM_THREAD_ID, SITE_URL). Never throws. */
function start() {
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token || bot) return bot;
    const rounds = process.env.ROUNDS || '';
    const house = [];
    try { if (process.env.HOUSE_PRIVATE_KEY) house.push(new ethers.Wallet(process.env.HOUSE_PRIVATE_KEY).address); } catch (e) { /* no house */ }
    bot = createBot({
      token, chatId: process.env.TELEGRAM_CHAT_ID || null, threadId: process.env.TELEGRAM_THREAD_ID || null, rounds, house,
      site: process.env.SITE_URL || 'https://www.tkombat.com', batchMs: (+process.env.TELEGRAM_BATCH_S || 20) * 1000,
      announceCards: process.env.TELEGRAM_CARDS !== 'off',
      file: path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'telegram.json'),
      getWatch: () => (rounds ? require('./keeper/watch').existing(rounds) : null),
      getBoard: () => (rounds ? require('./keeper/board').existing(rounds) : null),
      getBook: () => (rounds ? require('./keeper/cards').cardBook(rounds, null) : null),
    });
    bot.start();
  } catch (e) { console.log('[telegram] not started:', e.message); bot = null; }
  return bot;
}

module.exports = { createBot, start, stop: () => { try { if (bot) bot.stop(); } catch (e) { /* best effort */ } }, status: () => (bot ? bot.status() : { on: false }) };
