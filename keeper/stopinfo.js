// How a finished KombatRounds fight was stopped, with a real score for the stopped round.
//
// When a stoppage (a mid-round KO, a TKO or a one-hit KO) ends a fight, the contract records the Stoppage event and
// settles, but it never writes that round's scores (lastA / lastB stay 0) and emits no RoundDone. The arena used to
// show those zeros as "+0.000% ✓" and a level round. This reads the same onchain price history the contract read
// (each pool's oracle, `observe`) and scores the round the contract's way up to the stoppage second: each stock's
// average tick over the last 5 seconds up to the stoppage against its average over the round's first 5 seconds.
// For a mid-round KO that is exactly the lead the contract stopped the fight on.
//
// The pools' oracle history only reaches back so far (about 15 minutes), so each answer is kept: in memory, and in
// the fight's record (keeper/records.js stores it when the fight ends). GET /api/fightstop?id=<fight id>.
const { ethers } = require('ethers');
const { orient } = require('./knockdowns');
const KD = require('../web/knockdown');

const ABI = [
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function getBridges(uint256) view returns (address, address)',
  'function finishKind(uint256) view returns (uint8)',
  'function kdBps() view returns (uint16)', 'function oneBps() view returns (uint16)', 'function upBps() view returns (uint16)',
  'function countSecs() view returns (uint8)', 'function kdWin() view returns (uint8)', 'function oneWin() view returns (uint8)',
  'event Stoppage(uint256 indexed id, uint8 round, uint8 kind, uint8 second, uint8 loser)',
];
const POOL_ABI = ['function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)'];
const LEG = 30, BREAK = 60, SPOT = 5;
const KINDS = ['', 'ko', 'tko', 'out']; // finishKind: 1 KO on the lead, 2 TKO, 3 one-hit KO
const CHUNK = 2000, LOOKBACK = 40000; // blocks searched for the Stoppage log (200ms blocks: about 2 hours)

const done = new Map(); // `${rounds}:${id}` -> final answer
const inflight = new Map();

/** Each side's round move (a fraction, like the contract's score / 1e12) from the round start to second `sec`. */
async function scoreTo({ c, provider, card, start, sec, head }) {
  const [poolA, poolB] = await c.getCard(card);
  let br = [ethers.ZeroAddress, ethers.ZeroAddress];
  try { br = await c.getBridges(card); } catch (e) { /* contracts before bridges */ }
  // the seconds the contract averages: first 5s against the 5s up to the stop. A stop before second 9 (a knockdown or
  // one-hit KO right after the bell) would make those windows overlap, so there it is the first second against the stop second.
  const w = sec + 1 - SPOT >= SPOT ? SPOT : 1;
  const at = [start, start + w, start + sec + 1 - w, start + sec + 1];
  const ago = at.map((t) => head.timestamp - t);
  if (ago.some((x) => x < 0)) return null;
  const side = async (pool, bridge) => {
    const legs = [[pool, await orient(provider, pool, false)]];
    if (bridge && bridge !== ethers.ZeroAddress) legs.push([bridge, await orient(provider, bridge, true)]);
    let x = [0n, 0n, 0n, 0n];
    for (const [p, inv] of legs) {
      const [tc] = await new ethers.Contract(p, POOL_ABI, provider).observe(ago, { blockTag: head.number });
      x = x.map((v, i) => v + (inv ? -BigInt(tc[i]) : BigInt(tc[i])));
    }
    // average tick at each end; one tick is a 1e-4 move, as the contract scores it
    return (Number(x[3] - x[2]) / w - Number(x[1] - x[0]) / w) * 1e-4;
  };
  const [a, b] = await Promise.all([side(poolA, br[0]), side(poolB, br[1])]);
  return Number.isFinite(a) && Number.isFinite(b) ? { a, b } : null;
}

/**
 * The numbers the contract stopped the fight on, re-read exactly as its stoppage check reads them: the per-second
 * lead (A's dollar tick minus B's, whole ticks, 1 tick ~ 0.01%) from the round start to the stop second, scanned
 * with the contract's own knockdown settings. Ticks throughout. null if it can't be read.
 *   out: { kind:'out', s, who, swing, line, win }         a swing of `swing` ticks within `win` s; the line is `line`
 *   tko: { kind:'tko', s, who, downAt, swing, kdLine, need, back, count }  down on `swing` (line kdLine); needed `need`
 *        ticks back within `count` s, best was `back`
 *   ko:  { kind:'ko', s, who, lead, line }                the lead so far (5s averages) against the KO
 */
async function stopCall({ c, provider, card, start, sec, head }) {
  const [poolA, poolB, , , , , ko] = await c.getCard(card);
  let br = [ethers.ZeroAddress, ethers.ZeroAddress];
  try { br = await c.getBridges(card); } catch (e) { /* contracts before bridges */ }
  const num = async (f, d) => { try { return Number(await c[f]()); } catch (e) { return d; } };
  const R = { kd: await num('kdBps', 3300), one: await num('oneBps', 7500), up: await num('upBps', 500), count: await num('countSecs', 10),
    kdWin: await num('kdWin', 1), oneWin: await num('oneWin', 2), lko: true };
  const n = sec + 1;
  const ago = [];
  for (let i = 0; i <= n; i++) ago.push(head.timestamp - (start + i));
  if (ago.some((x) => x < 0)) return null;
  const side = async (pool, bridge) => {
    const legs = [[pool, await orient(provider, pool, false)]];
    if (bridge && bridge !== ethers.ZeroAddress) legs.push([bridge, await orient(provider, bridge, true)]);
    let x = ago.map(() => 0n);
    for (const [p, inv] of legs) {
      const [tc] = await new ethers.Contract(p, POOL_ABI, provider).observe(ago, { blockTag: head.number });
      x = x.map((v, i) => v + (inv ? -BigInt(tc[i]) : BigInt(tc[i])));
    }
    return KD.perSecond(x);
  };
  const [a, b] = await Promise.all([side(poolA, br[0]), side(poolB, br[1])]);
  const lead = a.map((v, i) => v - b[i]);
  const K = Number(ko), T = 1e8; // ko in 1e-12 units; 1 tick = 1e8
  const r = KD.scan(lead, K, R, false);
  if (!r.end) return { kind: '', lead };
  const who = r.end.winner === 'a' ? 'b' : 'a';
  const ev = r.events.filter((e) => e.who === who);
  if (r.end.kind === 'out') {
    const e = ev.find((x) => x.kind === 'out');
    return { kind: 'out', s: r.end.s, who, swing: e.swing, line: (K * R.one) / 1e4 / T, win: R.oneWin, lead };
  }
  if (r.end.kind === 'tko') {
    const d = [...ev].reverse().find((x) => x.kind === 'down');
    let back = 0;
    for (let i = d.s + 1; i <= r.end.s && i < lead.length; i++) back = Math.max(back, who === 'a' ? lead[i] - lead[d.s] : lead[d.s] - lead[i]);
    return { kind: 'tko', s: r.end.s, who, downAt: d.s, swing: d.swing, kdLine: (K * R.kd) / 1e4 / T, need: (K * R.up) / 1e4 / T, back, count: R.count, lead };
  }
  const e = ev.find((x) => x.kind === 'ko');
  return { kind: 'ko', s: r.end.s, who, lead: lead, run: e ? Math.abs(e.lead) : null, line: K / T };
}

async function findStop(c, provider, id, head) {
  const ev = c.interface.getEvent('Stoppage');
  const topics = [ev.topicHash, ethers.toBeHex(BigInt(id), 32)];
  for (let to = head.number; to > head.number - LOOKBACK; to -= CHUNK) {
    const logs = await provider.getLogs({ address: c.target, topics, fromBlock: Math.max(0, to - CHUNK + 1), toBlock: to });
    if (logs.length) {
      const l = logs[logs.length - 1], p = c.interface.parseLog(l);
      return { round: Number(p.args.round), kind: Number(p.args.kind), second: Number(p.args.second), loser: Number(p.args.loser) === 1 ? 'a' : 'b', block: l.blockNumber, tx: l.transactionHash };
    }
  }
  return null;
}

/**
 * { result: 0 } while the fight is on. Once it is over: result (1 A, 2 B, 3 refund), winner ('a' | 'b' | null), ko, kind
 * ('' decision or refund, 'ko', 'tko', 'out' = one-hit), and for a stoppage: round (1-based), second, loser, tx, and
 * score { a, b } for the stopped round (each stock's move, start to the stoppage second; null if it can't be read).
 * `record(id)` may return a saved answer (from the fight's record) for fights older than the oracle history.
 */
async function fightStop({ rounds, provider, id, record }) {
  const key = `${String(rounds).toLowerCase()}:${BigInt(id)}`;
  if (done.has(key)) return done.get(key);
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const c = new ethers.Contract(rounds, ABI, provider);
    const B = require('./board').existing(rounds); // the keeper's shared fight reads, when it runs here
    // a staked fight the keeper's watch follows is re-read on every event it emits (a stoppage, a settle): no read needed
    const Wt = require('./watch').existing(rounds), w = Wt && Wt.staked().find((x) => x.id === BigInt(id));
    const f = (w && w.f) || (B && await B.fight(BigInt(id), { maxAgeMs: 3000 })) || await c.getFight(BigInt(id));
    const result = Number(f.result);
    if (!result) return { result: 0 };
    let k = 0;
    try { k = Number(await c.finishKind(BigInt(id))); } catch (e) { /* contracts before knockdowns */ }
    const out = { result, winner: result === 1 ? 'a' : result === 2 ? 'b' : null, ko: f.ko, kind: KINDS[k] || '', round: Number(f.round), winsA: Number(f.winsA), winsB: Number(f.winsB) };
    if (k > 0) {
      const saved = record ? record(id) : null;
      if (saved && saved.second != null) Object.assign(out, saved, { result: out.result, winner: out.winner });
      else {
        const head = await provider.getBlock('latest');
        const st = await findStop(c, provider, id, head);
        if (st) { // a stoppage; a KO at the bell has none (its round was scored and RoundDone carries the score)
          Object.assign(out, { round: st.round, second: st.second, loser: st.loser, tx: st.tx, kind: KINDS[st.kind] || out.kind, score: null });
          const start = Number(f.bell) + (2 * LEG + BREAK) * (st.round - 1);
          try { out.score = await scoreTo({ c, provider, card: BigInt(id) >> 64n, start, sec: st.second, head }); } catch (e) { out.scoreError = String(e.shortMessage || e.message || e).slice(0, 120); }
          try { out.call = await stopCall({ c, provider, card: BigInt(id) >> 64n, start, sec: st.second, head }); } catch (e) { out.call = null; }
          if (!out.score && head.timestamp - (start + st.second) > 900) out.score = false; // past the oracle's reach: no score, ever
        } else out.atBell = true;
      }
    }
    if (out.score !== null || out.second == null) done.set(key, out); // keep it, unless the score is still missing (try again)
    if (done.size > 500) done.delete(done.keys().next().value);
    return out;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

module.exports = { fightStop, scoreTo, stopCall, KINDS, _done: done };
