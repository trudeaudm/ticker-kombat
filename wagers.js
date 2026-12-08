// My Wagers: every bet a wallet placed on Ticker Kombat, read from Base.
//
// Which bets a wallet placed comes from the Backed logs that leaderboard.js already indexes, on every
// contract in contracts.js (live and retired). This module adds what each fight did onchain: the
// matchup, each round's scores (RoundDone logs), the result and KO, and what the wallet is owed or was
// paid (claimable / claimed / Claimed logs). Finished fights are cached for good; running ones for a
// few seconds. Read with GET /api/wagers?addr=0x…
const { ethers } = require('ethers');
const { contracts } = require('./contracts');

const RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const ROUNDS_ABI = [
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function resultOf(uint256) view returns (uint8)',
  'function claimable(uint256, address) view returns (uint256)',
  'function claimed(uint256, address) view returns (bool)',
  'function settledAt(uint256) view returns (uint64)',
  'event RoundDone(uint256 indexed id, uint8 round, int256 scoreA, int256 scoreB, uint8 winsA, uint8 winsB)',
];
const MARATHON_ABI = [
  'function getTrack(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore, uint64 sigma, bool live)',
  'function races(uint256) view returns (uint64 start, uint64 end, uint64 close, uint64 sigma, uint8 stage, uint8 result, uint128 stakeA, uint128 stakeB, uint128 ticketsA, uint128 ticketsB, int256 scoreA, int256 scoreB)',
  'function raceTimes(uint256) view returns (uint256 start, uint256 end, uint256 close)',
  'function resultOf(uint256) view returns (uint8)',
  'function claimable(uint256, address) view returns (uint256)',
  'function claimed(uint256, address) view returns (bool)',
  'function settledAt(uint256) view returns (uint64)',
];
const ARENA_ABI = [
  'function getBout(uint256) view returns (tuple(address feedA, address feedB, uint64 start, uint64 end, uint16 koBps, uint8 result, bool ko, int256 a0, int256 b0, uint256 poolA, uint256 poolB, bytes8 tickA, bytes8 tickB))',
  'function claimable(uint256, address) view returns (uint256)',
  'function claimed(uint256, address) view returns (bool)',
];
const ABI = { rounds: ROUNDS_ABI, marathon: MARATHON_ABI, arena: ARENA_ABI };
const MASK = (1n << 64n) - 1n;
const ONE = 1e12; // contract returns are in units of 1e-12
const SWEEP = 24 * 3600; // auto-payout contracts send unclaimed wins after this long
const RESULT = ['pending', 'A', 'B', 'refund'];
const b8 = (h) => { try { return ethers.toUtf8String(ethers.getBytes(h)).replace(/\0+$/, ''); } catch (e) { return ''; } };
const usd = (x) => +(Number(x) / 1e6).toFixed(6);

let provider = null;
const prov = () => provider || (provider = new ethers.JsonRpcProvider(RPC, 8453, { staticNetwork: true }));
const handles = new Map();
const contractOf = (kind, addr) => {
  const k = kind + addr;
  if (!handles.has(k)) handles.set(k, new ethers.Contract(addr, ABI[kind], prov()));
  return handles.get(k);
};

// Small caches: forever for things that never change (cards, finished fights), a few seconds otherwise.
const cache = new Map();
async function cached(key, ms, fn) {
  const hit = cache.get(key);
  if (hit && (hit.forever || Date.now() - hit.at < ms)) return hit.p;
  const p = fn();
  const entry = { at: Date.now(), p, forever: false };
  cache.set(key, entry);
  try {
    const v = await p;
    if (v && v.final && !v.partial) entry.forever = true; // a settled fight never changes, unless a detail is still missing
    return v;
  } catch (e) {
    cache.delete(key);
    throw e;
  }
}
setInterval(() => { const old = Date.now() - 10 * 60 * 1000; for (const [k, v] of cache) if (!v.forever && v.at < old) cache.delete(k); }, 60 * 1000).unref();

// ---------------------------------------------------------------- one fight

async function roundsFight(c, id, fromBlock) {
  const C = contractOf('rounds', c);
  const card = id >> 64n;
  const meta = await cached(`card:${c}:${card}`, 0, async () => {
    const [poolA, poolB, tA, tB, , bo, ko] = await C.getCard(card);
    return { final: true, A: b8(tA) || 'A', B: b8(tB) || 'B', bo: Number(bo), ko: Number(ko) / ONE, poolA: poolA.toLowerCase(), poolB: poolB.toLowerCase() };
  });
  return cached(`fight:${c}:${id}`, 5000, async () => {
    const [f, res] = await Promise.all([C.getFight(id), C.resultOf(id)]);
    const result = Number(res);
    let rounds = [];
    if (Number(f.round) > 0 || result) {
      try {
        // never ask past the chain head: RPCs reject (or return nothing for) a range that ends in the future, which
        // hid the round boxes on every fight settled in the last ~100 minutes
        const head = await cached('head', 2000, () => prov().getBlockNumber());
        const logs = await prov().getLogs({ address: c, topics: [C.interface.getEvent('RoundDone').topicHash, ethers.toBeHex(id, 32)], fromBlock: Math.max(0, fromBlock - 200), toBlock: Math.min(head, fromBlock + 3000) });
        rounds = logs.map((l) => C.interface.parseLog(l)).filter(Boolean).map((p) => ({
          round: Number(p.args.round), scoreA: Number(p.args.scoreA) / ONE, scoreB: Number(p.args.scoreB) / ONE,
          winsA: Number(p.args.winsA), winsB: Number(p.args.winsB),
        }));
      } catch (e) { /* round detail is optional; read it again next time */ }
    }
    // a stoppage (KO, TKO or one-hit KO) emits no RoundDone: its round box comes from keeper/stopinfo.js, which also
    // reads that round's score up to the stoppage second (the contract stores none)
    let kind = '';
    if (f.ko && (result === 1 || result === 2)) {
      try {
        const R = require('./keeper/records');
        const record = (fid) => { try { const b = R.read(R.fileOf(BigInt(fid), c)); const j = b && JSON.parse(b); return j && j.stop && j.stop.second != null ? j.stop : null; } catch (e) { return null; } };
        const st = await require('./keeper/stopinfo').fightStop({ rounds: c, provider: prov(), id, record });
        kind = (st && st.kind) || '';
        if (st && st.second != null && !rounds.some((r) => r.round === st.round)) {
          rounds.push({ round: st.round, stop: st.kind, second: st.second, loser: st.loser,
            scoreA: st.score ? st.score.a : null, scoreB: st.score ? st.score.b : null, winsA: Number(f.winsA), winsB: Number(f.winsB) });
          rounds.sort((a, b) => a.round - b.round);
        }
      } catch (e) { /* the box is optional; read it again next time */ }
    }
    let settledAt = 0;
    if (result === 1 || result === 2) { try { settledAt = Number(await C.settledAt(id)); } catch (e) { /* old contract */ } }
    return {
      final: result !== 0 && Number(f.result) !== 0, // an abandoned fight reads as refund before anyone settles it
      ...meta, card: Number(card), index: Number(id & MASK), result: RESULT[result], ko: f.ko, finish: kind,
      winsA: Number(f.winsA), winsB: Number(f.winsB), roundsDone: Number(f.round), bell: Number(f.bell),
      potA: usd(f.amtA), potB: usd(f.amtB), rounds, settledAt,
      partial: rounds.length < Number(f.round), // round boxes not all read yet: don't cache this for good
    };
  });
}

async function marathonRace(c, id) {
  const C = contractOf('marathon', c);
  const track = id >> 64n;
  const meta = await cached(`track:${c}:${track}`, 0, async () => {
    const t = await C.getTrack(track);
    return { final: true, A: b8(t.tickA) || 'A', B: b8(t.tickB) || 'B', poolA: t.poolA.toLowerCase(), poolB: t.poolB.toLowerCase() };
  });
  return cached(`race:${c}:${id}`, 5000, async () => {
    const [r, res, times] = await Promise.all([C.races(id), C.resultOf(id), C.raceTimes(id)]);
    const result = Number(res);
    let settledAt = 0;
    if (result === 1 || result === 2) { try { settledAt = Number(await C.settledAt(id)); } catch (e) { /* old contract */ } }
    return {
      final: result !== 0 && Number(r.result) !== 0,
      ...meta, card: Number(track), index: Number(id & MASK), result: RESULT[result], ko: false, bo: 1,
      start: Number(times.start), end: Number(times.end), close: Number(times.close),
      retA: Number(r.scoreA) / ONE, retB: Number(r.scoreB) / ONE, potA: usd(r.stakeA), potB: usd(r.stakeB), settledAt,
    };
  });
}

async function arenaBout(c, id) {
  const C = contractOf('arena', c);
  return cached(`bout:${c}:${id}`, 5000, async () => {
    const b = await C.getBout(id);
    const result = Number(b.result);
    return {
      final: result !== 0, A: b8(b.tickA) || 'A', B: b8(b.tickB) || 'B', card: Number(id), index: Number(id), bo: 1,
      result: RESULT[result], ko: b.ko, start: Number(b.start), end: Number(b.end), potA: usd(b.poolA), potB: usd(b.poolB), settledAt: 0,
    };
  });
}

// ---------------------------------------------------------------- one wallet

/** What `who` is owed on a fight right now, and whether they already took it. */
function owed(kind, c, id, who, final) {
  return cached(`owed:${c}:${id}:${who}`, final ? 15000 : 5000, async () => {
    const C = contractOf(kind, c);
    const [cl, done] = await Promise.all([C.claimable(id, who), C.claimed(id, who)]);
    return { claimable: usd(cl), claimed: done };
  });
}

function stateOf(kind, f, now) {
  if (f.result !== 'pending') return f.result;
  if (kind === 'rounds') return f.bell && now >= f.bell ? 'live' : 'open';
  return f.start && now >= f.start ? 'live' : 'open';
}

async function wagersOf(addr, { betsOf, claimsOf, records } = {}) {
  const who = String(addr).toLowerCase();
  const lb = require('./leaderboard');
  const { bets, updated, error } = (betsOf || lb.betsOf)(who, 150);
  const paidBy = (claimsOf || lb.claimsOf)(who);
  const cfg = contracts();
  const manual = new Set(cfg.manualOnly);
  const live = new Set([cfg.rounds.live, cfg.marathon.live, cfg.arena.live]);
  let recs = [];
  try { recs = records || require('./keeper/records').list(); } catch (e) { /* no records here */ }
  const now = Math.floor(Date.now() / 1000);

  // one entry per fight; a wallet that backed both sides gets both stakes on one entry
  const fights = new Map();
  for (const b of bets) {
    const k = b.c + ':' + b.id;
    const e = fights.get(k) || { kind: b.kind, c: b.c, id: b.id, stake: [0, 0], at: b.at, t: b.t, tx: b.tx };
    e.stake[b.side] = +(e.stake[b.side] + b.amt).toFixed(6);
    if (b.at < e.at) { e.at = b.at; e.t = b.t; e.tx = b.tx; }
    fights.set(k, e);
  }

  const rows = await mapLimit([...fights.values()], 8, async (e) => {
    const id = BigInt(e.id);
    const base = { kind: e.kind, contract: e.c, id: e.id, liveContract: live.has(e.c), autoPay: !manual.has(e.c), t: e.t, tx: e.tx, stakeA: e.stake[0], stakeB: e.stake[1] };
    try {
      const f = e.kind === 'rounds' ? await roundsFight(e.c, id, e.at) : e.kind === 'marathon' ? await marathonRace(e.c, id) : await arenaBout(e.c, id);
      const o = await owed(e.kind, e.c, id, who, f.final);
      const state = stateOf(e.kind, f, now);
      const staked = e.stake[0] + e.stake[1];
      const paid = paidBy.get(e.c + ':' + e.id) || 0;
      // what the wallet gets back from this fight: owed now, or already paid
      const back = o.claimable > 0 ? o.claimable : o.claimed ? paid : 0;
      let outcome = state; // open | live | refund | won | lost
      if (state === 'A' || state === 'B') {
        const w = state === 'A' ? 0 : 1;
        outcome = e.stake[w] > 0 ? 'won' : 'lost';
      }
      const rec = e.kind === 'rounds' && recs.find((r) => r.id === e.id && (!r.contract || r.contract.toLowerCase() === e.c));
      return {
        ...base, outcome, ...f, final: undefined, partial: undefined, staked: +staked.toFixed(6),
        returned: +back.toFixed(6), net: outcome === 'lost' ? -staked : outcome === 'won' || outcome === 'refund' ? +(back - staked).toFixed(6) : 0,
        claimable: o.claimable, claimed: o.claimed,
        autoSendAt: base.autoPay && outcome === 'won' && o.claimable > 0 && f.settledAt ? f.settledAt + SWEEP : 0,
        record: rec ? rec.file : null,
      };
    } catch (err) {
      return { ...base, outcome: 'unknown', staked: e.stake[0] + e.stake[1], error: String(err.shortMessage || err.message || err).slice(0, 120) };
    }
  });
  rows.sort((a, b) => (b.t || 0) - (a.t || 0));
  const sum = (f) => +rows.reduce((s, r) => s + (f(r) || 0), 0).toFixed(2);
  return {
    addr: who, updated, error, contracts: cfg,
    totals: {
      fights: rows.length,
      open: rows.filter((r) => r.outcome === 'open' || r.outcome === 'live').length,
      wagered: sum((r) => r.staked),
      won: rows.filter((r) => r.outcome === 'won').length,
      lost: rows.filter((r) => r.outcome === 'lost').length,
      net: sum((r) => r.net),
      toCollect: sum((r) => r.claimable),
    },
    wagers: rows,
  };
}

async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// one in-flight lookup per wallet, reused for a few seconds
const inflight = new Map();
function wagers(addr, { fresh = false } = {}) {
  const k = String(addr).toLowerCase(), hit = inflight.get(k);
  if (fresh) { // right after a claim: re-read what this wallet is owed
    for (const key of cache.keys()) if (key.startsWith('owed:') && key.endsWith(':' + k)) cache.delete(key);
  } else if (hit && Date.now() - hit.at < 4000) return hit.p;
  const p = wagersOf(k);
  inflight.set(k, { at: Date.now(), p });
  p.catch(() => inflight.delete(k));
  return p;
}

module.exports = { wagers, wagersOf, _setProvider: (p) => { provider = p; handles.clear(); cache.clear(); } };
