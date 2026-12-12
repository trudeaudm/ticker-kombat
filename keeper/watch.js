// Fight watch: which KombatRounds fights have USDC staked, kept current by the contract's own events instead of polling.
//
// Triggers (instant):
//   - every log the Rounds contract emits (Backed, Snapped, RoundDone, Stoppage, Settled, CardLive, CardAdded, ...),
//     pushed over a websocket subscription (keeper/logsocket.js): the fight it names is re-read straight away;
//   - a nudge from this server (a player's browser saying it just placed a bet, the keeper after a transaction).
// Backup (David, Dec 12 2026): a sweep every SWEEP_MS (default 10s, WATCH_SWEEP_MS) reads every live card's status and
// current fight in two calls, so a dropped socket or a missed event is picked up within seconds.
//
// The keeper, fight recorder, house seed and card rotation read this instead of each polling the contract. Fight times
// are fixed by the contract (bells, rounds, breaks), so they set their own timers from it and call the chain only when
// something is due.
const { ethers } = require('ethers');
const { logSocket } = require('./logsocket');

const LEG = 30, BREAK = 60, ROUND = 2 * LEG + BREAK;
const CARD_EVENTS = new Set([ethers.id('CardLive(uint256,bool)'), ethers.id('CardAdded(uint256,address,address,bytes8,bytes8,uint8,uint64)')]);
const SETTLED = ethers.id('Settled(uint256,uint8,bool)');

/** When a staked fight next needs a checkpoint (unix s), or null: one-sided at the bell, else at its round's end. */
function dueAt(f) {
  if (!f || Number(f.result) !== 0 || f.amtA + f.amtB === 0n) return null;
  const bell = Number(f.bell);
  if (Number(f.round) === 0 && (f.amtA === 0n || f.amtB === 0n)) return bell;
  return bell + Number(f.round) * ROUND + 2 * LEG;
}

const watches = new Map();

function fightWatch(rounds, board, { sweepMs = +process.env.WATCH_SWEEP_MS || 10000, socket = true, log = console.log } = {}) {
  const key = String(rounds).toLowerCase();
  if (watches.has(key)) return watches.get(key);
  const staked = new Map(); // id string -> { id, card, f }
  const subs = new Set(); // fn(kind, info)
  const settledSeen = new Set();
  let off = 0, sweeping = null, lastSweep = 0, timer = null, sock = null, known = [];
  const emit = (kind, info) => { for (const fn of subs) { try { fn(kind, info); } catch (e) { /* a listener's own problem */ } } };

  const take = (id, f) => {
    const k = id.toString(), was = staked.get(k);
    // a settle seen by a read (the event itself may have been missed): once per fight
    if (was && f && Number(was.f.result) === 0 && Number(f.result) !== 0 && !settledSeen.has(k)) { settledSeen.add(k); emit('settled', { id: BigInt(id) }); }
    if (f && f.amtA + f.amtB > 0n && (Number(f.result) === 0 || was)) {
      staked.set(k, { id: BigInt(id), card: Number(BigInt(id) >> 64n), f });
      if (Number(f.result) !== 0 && !(was && Number(was.f.result) !== 0)) setTimeout(() => staked.delete(k), 120000).unref(); // kept a while so the recorder sees the end
      if (settledSeen.size > 500) for (const x of [...settledSeen].slice(0, 250)) settledSeen.delete(x);
    }
    return !was || !f || was.f.amtA !== f.amtA || was.f.amtB !== f.amtB || was.f.round !== f.round || was.f.result !== f.result;
  };
  const clock = (snap) => { if (snap && snap.now) off = snap.now - snap.at / 1000; };

  /** Read every live card's status and current fight (plus every staked fight): the backup to the events. */
  async function sweep(why = 'sweep') {
    if (sweeping) return sweeping;
    sweeping = (async () => {
      // one request: every card's status plus the fights we already know of (a card's fight id only changes once a
      // staked fight ends, so these are nearly always the current ones); a new id costs one more read
      const t0 = Date.now();
      const snap = await board.read({ maxAgeMs: 0, fights: [...new Set([...known, ...staked.keys()])] });
      clock(snap);
      const ids = [...new Set([...snap.cards.filter((k) => k.status).map((k) => k.status.id.toString()), ...staked.keys()])];
      known = snap.cards.filter((k) => k.status).map((k) => k.status.id.toString());
      const fm = ids.length ? await board.fights(ids, { maxAgeMs: Math.max(0, Date.now() - t0) + 50 }) : new Map();
      let changed = false;
      for (const k of ids) if (fm.has(k) && take(BigInt(k), fm.get(k))) changed = true;
      lastSweep = Date.now();
      emit('sweep', { why, snap, changed });
      return snap;
    })().finally(() => { sweeping = null; });
    return sweeping;
  }

  /** Re-read fights now (an event or a nudge named them). */
  async function refresh(ids, why = 'event') {
    const fm = await board.fights(ids, { maxAgeMs: 0 });
    for (const id of ids) { const f = fm.get(BigInt(id).toString()); if (f) take(BigInt(id), f); emit('fight', { id: BigInt(id), f, why }); }
  }

  const pending = new Set();
  let flushT = null;
  function onLog(l) {
    if (!l || l.removed || !l.topics || !l.topics.length) return;
    emit('log', { log: l });
    if (CARD_EVENTS.has(l.topics[0])) { board.book.invalidate(); board.invalidate(); emit('cards', { log: l }); return; }
    if (!l.topics[1]) return;
    pending.add(BigInt(l.topics[1]).toString());
    if (l.topics[0] === SETTLED) { const k = BigInt(l.topics[1]).toString(); if (!settledSeen.has(k)) { settledSeen.add(k); emit('settled', { id: BigInt(l.topics[1]) }); } }
    // a short beat: one transaction emits several logs, and the node answering the read should have the block
    if (!flushT) flushT = setTimeout(() => { flushT = null; const ids = [...pending]; pending.clear(); refresh(ids).catch(() => sweep('event read failed').catch(() => {})); }, 400);
  }

  const W = {
    /** Staked fights: [{ id, card, f }], newest reads. */
    staked: () => [...staked.values()],
    /** The chain's clock (unix s), from the last sweep's block time. */
    now: () => Date.now() / 1000 + off,
    on(fn) { subs.add(fn); return () => subs.delete(fn); },
    sweep, refresh,
    /** Something happened on this fight (a bet from the site, a keeper transaction): read it now. */
    nudge(id) { onLog({ topics: ['0x', ethers.toBeHex(BigInt(id), 32)] }); },
    live: () => !!(sock && sock.live()),
    /** Contract events come over a websocket here (else only the backup sweep). */
    events: () => !!(sock && !sock.status().off),
    status: () => ({ staked: W.staked().map((x) => ({ id: x.id.toString(), card: x.card, round: Number(x.f.round), result: Number(x.f.result), usd: Number(x.f.amtA + x.f.amtB) / 1e6, dueAt: dueAt(x.f) })),
      lastSweepAgoS: lastSweep ? Math.round((Date.now() - lastSweep) / 1000) : null, sweepEveryS: sweepMs / 1000, websocket: sock ? sock.status() : { off: true } }),
    stop() { clearInterval(timer); if (sock) sock.stop(); watches.delete(key); },
  };
  // card live flags change only with CardLive / CardAdded events, which invalidate the card book at once: its
  // backup refresh can be slow
  if (socket) sock = logSocket({ filter: { address: rounds }, onLog, onUp: () => sweep('websocket up').catch(() => {}), who: 'keeper events ws', log });
  if (sock && !sock.status().off && board.book && board.book.setTtl) board.book.setTtl(5 * 60000);
  sweep('start').catch(() => {});
  timer = setInterval(() => { if (Date.now() - lastSweep >= sweepMs - 200) sweep().catch((e) => log('[events] sweep failed:', e.shortMessage || e.message || e)); }, Math.min(sweepMs, 2000));
  watches.set(key, W);
  return W;
}

module.exports = { fightWatch, dueAt, existing: (rounds) => watches.get(String(rounds).toLowerCase()) || null, _reset: () => { for (const w of watches.values()) w.stop(); watches.clear(); } };
