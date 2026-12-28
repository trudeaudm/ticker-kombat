// node --test test/telegram.test.js  — the Telegram community bot (telegram.js) against a fake Telegram API. No network.
const test = require('node:test');
const assert = require('node:assert');
const { ethers } = require('ethers');
const { createBot } = require('../telegram');

const ROUNDS = '0xbafdca1211f86f955b56ceaa56093136c82e9d3f';
const COIN = ethers.AbiCoder.defaultAbiCoder();
const id = (card, idx) => (BigInt(card) << 64n) | BigInt(idx);
const topic = (v) => ethers.toBeHex(v, 32);
const WHO = '0x' + 'ab'.repeat(20);
const HOUSE = '0x' + 'cd'.repeat(20);
const tick = (s) => ethers.hexlify(ethers.toUtf8Bytes(s.padEnd(8, '\0')));

function fakes({ fail = null } = {}) {
  const sent = [];
  const fetch = async (url, init) => {
    const method = url.split('/').pop(), body = JSON.parse(init.body);
    if (method === 'getUpdates') { await new Promise((r) => setTimeout(r, 5)); return { json: async () => ({ ok: true, result: [] }) }; }
    sent.push({ method, body });
    if (fail && fail(method)) return { json: async () => ({ ok: false, description: 'Bad Request: wrong file' }) };
    return { json: async () => ({ ok: true, result: {} }) };
  };
  const subs = new Set();
  const fights = new Map();
  const W = { on: (fn) => { subs.add(fn); return () => subs.delete(fn); }, staked: () => [...fights.entries()].map(([k, f]) => ({ id: BigInt(k), f })), now: () => 1000 };
  const emit = (kind, info) => { for (const fn of subs) fn(kind, info); };
  const book = { all: async () => [{ i: 0, A: 'NVDA', B: 'SNDK', bo: 3 }, { i: 1, A: 'META', B: 'GOOGL', bo: 3 }] };
  const testers = { publicStats: (a) => ({ addr: a, pts: 1400, fights: 3, wins: 2, kos: 1, refs: 0, airdrop: { score: 25400, ptsWagered: 1000, ptsWon: 1400, ptsCap: 250000, usdcWagered: 2, usdcWon: 0, usdcFights: 1 } }),
    handle: (req, res, url, json) => json(res, 200, { rows: [{ addr: WHO, pts: 1400, airdrop: { score: 25400 } }] }) };
  const leaderboard = { stats: () => new Map([[WHO, { bets: 4, wagered: 3.5 }]]), board: () => ({ rows: [{ addr: WHO, wagered: 3.5, collected: 2, bets: 4 }] }) };
  return { sent, fetch, W, emit, fights, book, testers, leaderboard };
}

function make(F, extra = {}) {
  return createBot({ token: 'T', chatId: '-100', rounds: ROUNDS, house: [HOUSE], batchMs: 10, gapMs: 0, settleWaitMs: 0, pointsWaitMs: 5,
    fetch: F.fetch, getWatch: () => F.W, getBook: () => F.book, getBoard: () => null, testers: () => F.testers, leaderboard: () => F.leaderboard, log: () => {}, ...extra });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('wagers within the batch window go out as one post, first one with the fight card image', async () => {
  const F = fakes(), bot = make(F);
  bot.start({ commands: false });
  const fid = id(0, 7);
  F.fights.set(fid.toString(), { amtA: 5_000000n, amtB: 0n, round: 0, bell: 1180, result: 0 });
  const backed = (who, side, amt, h) => F.emit('log', { log: { address: ROUNDS, topics: [ethers.id('Backed(uint256,address,uint8,uint256,uint256)'), topic(fid), topic(BigInt(who))], data: COIN.encode(['uint8', 'uint256', 'uint256'], [side, amt, amt]), transactionHash: h, index: 0 } });
  backed(WHO, 1, 3_000000n, '0x01');
  backed(HOUSE, 1, 2_000000n, '0x02');
  backed(HOUSE, 1, 2_000000n, '0x02'); // same log again (socket + sweep): ignored
  await wait(60);
  assert.strictEqual(F.sent.length, 1);
  const m = F.sent[0];
  assert.strictEqual(m.method, 'sendPhoto');
  assert.match(m.body.photo, /\/og\/fight\/bafdca\/0\/7\.png$/);
  assert.match(m.body.caption, /NVDA vs SNDK/);
  assert.match(m.body.caption, /\$3 on <b>NVDA<\/b> · 0xabab…abab/);
  assert.match(m.body.caption, /\$2 on <b>NVDA<\/b> · house/);
  assert.match(m.body.caption, /bell in 3m/);
  assert.match(m.body.caption, /back SNDK for the whole pot/);
  assert.match(m.body.caption, /\/fight\/bafdca\/0\/7"/);
  // a later wager on the same fight: words only
  backed(WHO, 2, 1_000000n, '0x03');
  await wait(60);
  assert.strictEqual(F.sent[1].method, 'sendMessage');
  bot.stop();
});

test('results post the winner with the dance GIF, once; a failed GIF falls back to words', async () => {
  const F = fakes({ fail: (m) => m === 'sendAnimation' }), bot = make(F);
  bot.start({ commands: false });
  const fid = id(1, 3);
  F.fights.set(fid.toString(), { amtA: 4_000000n, amtB: 6_000000n, round: 2, bell: 0, result: 2, ko: false, winsA: 1, winsB: 2 });
  F.emit('settled', { id: fid });
  F.emit('settled', { id: fid });
  await wait(40);
  const texts = F.sent.map((s) => s.body.caption || s.body.text);
  assert.strictEqual(F.sent.filter((s) => s.method === 'sendAnimation').length, 1);
  assert.strictEqual(F.sent.filter((s) => s.method === 'sendMessage').length, 1);
  assert.match(texts[1], /<b>GOOGL<\/b> beats META on rounds 2-1/);
  assert.match(texts[1], /split the \$10 pot/);
  assert.match(texts[1], /\?replay/);
  bot.stop();
});

test('stoppages, new matchups and points wins are announced', async () => {
  const F = fakes(), bot = make(F, { points: () => ({ onSettled: (fn) => { F.ptsFn = fn; return () => {}; } }) });
  bot.start({ commands: false });
  const fid = id(0, 9);
  F.emit('log', { log: { address: ROUNDS, topics: [ethers.id('Stoppage(uint256,uint8,uint8,uint8,uint8)'), topic(fid)], data: COIN.encode(['uint8', 'uint8', 'uint8', 'uint8'], [1, 2, 41, 2]) } });
  F.emit('log', { log: { address: ROUNDS, topics: [ethers.id('CardAdded(uint256,address,address,bytes8,bytes8,uint8,uint64)'), topic(5n)], data: COIN.encode(['address', 'address', 'bytes8', 'bytes8', 'uint8', 'uint64'], [WHO, HOUSE, tick('AMZN'), tick('MSFT'), 1, 0]) } });
  F.ptsFn({ id: fid.toString(), result: 1, paid: 140 });
  F.ptsFn({ id: fid.toString(), result: 1, paid: 0 });
  await wait(40);
  const texts = F.sent.map((s) => s.body.text);
  assert.ok(texts.some((t) => /TKO!<\/b> NVDA drops SNDK in round 2 \(41s in\)/.test(t)), texts.join('\n'));
  assert.ok(texts.some((t) => /New matchup on the card: <b>AMZN vs MSFT<\/b> \(one round wildcard\)/.test(t)));
  assert.ok(texts.some((t) => /1 of 2 points players called it on <b>NVDA<\/b> and collected 140 pts/.test(t)));
  bot.stop();
});

test('commands: points by address or linked wallet, leaders, backers, chatid', async () => {
  const F = fakes(), bot = make(F);
  let n = 1;
  const say = async (text, from = 1) => { await bot._onCommand({ message_id: n++, text, from: { id: from }, chat: { id: 42 } }); await wait(5); return F.sent.at(-1).body.text; };
  assert.match(await say('/points'), /\/link 0xYourWallet/);
  assert.match(await say('/link ' + WHO, 2), /Linked 0xabab…abab/);
  const pts = await say('/points@TkoBot', 3);
  assert.match(pts, /\/points 0xYourWallet/); // user 3 never linked
  F.sent.length = 0;
  await wait(2100); // per-user command throttle is 2s
  const mine = await say('/points', 2);
  assert.match(mine, /Points: <b>1,400<\/b>/);
  assert.match(mine, /Airdrop score: <b>25,400<\/b>/);
  assert.match(mine, /All USDC bets: 4 \(\$3.50\)/);
  assert.match(await say('/leaders', 4), /1\. 0xabab…abab · 25,400 · 1,400 pts/);
  assert.match(await say('/backers', 5), /\$3.50 wagered · \$2 collected · 4 bets/);
  assert.match(await say('/chatid', 6), /<code>42<\/code>/);
  assert.strictEqual(F.sent.at(-1).body.reply_to_message_id, n - 1);
  bot.stop();
});

test('a broken data module or Telegram outage never throws out of the bot', async () => {
  const F = fakes();
  F.testers.publicStats = () => { throw new Error('boom'); };
  const bot = make(F, { fetch: async () => { throw new Error('network down'); } });
  bot.start({ commands: false });
  await bot._onCommand({ message_id: 1, text: '/points ' + WHO, from: { id: 9 }, chat: { id: 1 } });
  F.emit('log', { log: { address: ROUNDS, topics: [ethers.id('Stoppage(uint256,uint8,uint8,uint8,uint8)'), topic(id(0, 1))], data: '0x1234' } }); // undecodable
  F.emit('settled', { id: id(0, 99) }); // unknown fight
  await wait(40);
  assert.ok(bot.status().failed >= 1);
  bot.stop();
});
