// One shared, cheap view of what every live KombatRounds card is doing right now, for every loop on the server
// (the keeper's checkpoint and stoppage pass, the fight recorder, the house seed, card rotation, the deploy window,
// the arena's stoppage check).
//
// Before this, each of those loops asked the contract card by card: status(card) then getFight(id), for each of the
// five live cards, every 2-9 seconds, each loop on its own, which was most of the site's RPC bill. Now:
//   read()     one Multicall3 eth_call returns dueRounds(), the chain's block number and timestamp, and status() of
//              every live card, cached for a second or so and shared by every caller;
//   fights()   one Multicall3 eth_call returns getFight() for any number of fight ids, each cached briefly.
// Callers say how old an answer they can use (maxAgeMs). Same contract, same views, same numbers: only fewer requests.
// If Multicall3 can't be reached, it falls back to plain calls one by one.
const { ethers } = require('ethers');
const { cardBook } = require('./cards');

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MC = new ethers.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])',
  'function getCurrentBlockTimestamp() view returns (uint256 timestamp)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
]);
const R = new ethers.Interface([
  'function dueRounds() view returns (uint256[])',
  'function status(uint256) view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
]);
try { require('../rpcstats').nameSelectors(MC); require('../rpcstats').nameSelectors(R); } catch (e) { /* stats only */ }

const boards = new Map(); // rounds address -> board

function fightBoard(rounds, provider, { book: book0 = null } = {}) {
  const key = String(rounds).toLowerCase();
  if (boards.has(key)) return boards.get(key);
  const book = book0 || cardBook(rounds, provider);
  const plain = new ethers.Contract(rounds, R, provider);
  const mc = new ethers.Contract(MULTICALL3, MC, provider);
  let snap = null, pendingSnap = null, noMc = false;
  const fightCache = new Map(); // id string -> { at, f, pending }

  const agg = async (calls) => {
    const res = await mc.aggregate3.staticCall(calls.map(([target, data]) => ({ target, allowFailure: true, callData: data })));
    return res.map((r) => (r.success ? r.returnData : null));
  };

  // also: fight ids (strings) whose getFight rides along in the same call (the watch's sweep: one request, not two)
  async function readNow(also = []) {
    const live = await book.live();
    if (!noMc) {
      try {
        const calls = [[rounds, R.encodeFunctionData('dueRounds')], [MULTICALL3, MC.encodeFunctionData('getCurrentBlockTimestamp')],
          [MULTICALL3, MC.encodeFunctionData('getBlockNumber')], ...live.map((k) => [rounds, R.encodeFunctionData('status', [k.i])]),
          ...also.map((k) => [rounds, R.encodeFunctionData('getFight', [BigInt(k)])])];
        const out = await agg(calls);
        also.forEach((k, j) => { const d = out[3 + live.length + j]; if (d) fightCache.set(k, { at: Date.now(), f: R.decodeFunctionResult('getFight', d)[0] }); });
        if (!out[1] || !out[2]) throw new Error('multicall: no block');
        const due = out[0] ? [...R.decodeFunctionResult('dueRounds', out[0])[0]] : null;
        const cards = live.map((k, j) => {
          const d = out[3 + j];
          if (!d) return { ...k, status: null };
          const s = R.decodeFunctionResult('status', d);
          return { ...k, status: { id: s.id, bell: Number(s.bell), open: s.open, wA: s.wA, wB: s.wB } };
        });
        return { at: Date.now(), now: Number(MC.decodeFunctionResult('getCurrentBlockTimestamp', out[1])[0]),
          block: Number(MC.decodeFunctionResult('getBlockNumber', out[2])[0]), due, cards };
      } catch (e) {
        if (/missing revert data|could not decode|CALL_EXCEPTION|BAD_DATA|no block/i.test(String((e && (e.code || '')) + ' ' + (e && e.message)))) noMc = true;
        else throw e;
      }
    }
    const [head, due] = await Promise.all([provider.getBlock('latest'), plain.dueRounds().then((x) => [...x], () => null)]);
    const cards = [];
    for (const k of live) {
      try { const s = await plain.status(k.i); cards.push({ ...k, status: { id: s.id, bell: Number(s.bell), open: s.open, wA: s.wA, wB: s.wB } }); } catch (e) { cards.push({ ...k, status: null }); }
    }
    return { at: Date.now(), now: Number(head.timestamp), block: Number(head.number), due, cards };
  }

  const board = {
    book,
    /** dueRounds, chain time/block and every live card's status(), at most maxAgeMs old. */
    async read({ maxAgeMs = 1000, fights: also = [] } = {}) {
      if (snap && Date.now() - snap.at <= maxAgeMs) return snap;
      pendingSnap ||= readNow(also.map((x) => BigInt(x).toString())).then((s) => { snap = s; return s; }).finally(() => { pendingSnap = null; });
      return pendingSnap;
    },
    /** getFight() for each id (bigint), each at most maxAgeMs old. Returns a Map id string -> fight. */
    async fights(ids, { maxAgeMs = 1000 } = {}) {
      const want = [...new Set(ids.map((x) => BigInt(x).toString()))];
      const stale = want.filter((k) => { const c = fightCache.get(k); return !(c && c.f && Date.now() - c.at <= maxAgeMs) && !(c && c.pending); });
      if (stale.length) {
        const p = (async () => {
          let got = null;
          if (!noMc) {
            try {
              const out = await agg(stale.map((k) => [rounds, R.encodeFunctionData('getFight', [BigInt(k)])]));
              got = out.map((d) => (d ? R.decodeFunctionResult('getFight', d)[0] : null));
            } catch (e) { got = null; }
          }
          if (!got) got = await Promise.all(stale.map((k) => plain.getFight(BigInt(k)).catch(() => null)));
          stale.forEach((k, j) => { if (got[j]) fightCache.set(k, { at: Date.now(), f: got[j] }); else fightCache.delete(k); });
        })();
        for (const k of stale) fightCache.set(k, { ...(fightCache.get(k) || {}), pending: p });
        try { await p; } finally { for (const k of stale) { const c = fightCache.get(k); if (c && c.pending === p) delete c.pending; } }
      }
      // ids another caller is already fetching
      await Promise.all(want.map((k) => { const c = fightCache.get(k); return c && c.pending ? c.pending.catch(() => {}) : null; }));
      if (fightCache.size > 300) for (const k of [...fightCache.keys()].slice(0, fightCache.size - 200)) fightCache.delete(k);
      const m = new Map();
      for (const k of want) { const c = fightCache.get(k); if (c && c.f) m.set(k, c.f); }
      return m;
    },
    /** One fight, at most maxAgeMs old (null if it couldn't be read). */
    async fight(id, opts) { return (await board.fights([id], opts)).get(BigInt(id).toString()) || null; },
    /** The newest snapshot anyone read, without asking the chain (null if none yet). */
    peek() { return snap; },
    /** Call after this server sends a transaction that changes fights, so the next read is fresh. */
    invalidate() { snap = null; fightCache.clear(); },
  };
  boards.set(key, board);
  return board;
}

module.exports = { fightBoard, existing: (rounds) => boards.get(String(rounds).toLowerCase()) || null, _reset: () => boards.clear() };
