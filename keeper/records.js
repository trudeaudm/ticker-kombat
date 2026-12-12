// Fight records: a permanent, auditable log of every real-money KombatRounds fight.
//
// For each fight with USDC staked, this saves to DATA_DIR/fights/<contract tag>-<card>-<index>.json (the tag is the
// contract address's first 6 hex digits, as in /fight/<tag>/<card>/<index> links; records saved before Dec 3 2026 are
// <card>-<index>.json):
//   - the card (tickers, the pools the contract scores, best of, KO line) and the round schedule,
//   - every swap the arena used during the rounds, in arrival order: block, log index, tx hash, pool, buy/sell, size,
//     price, and what it did in the arena: each side's return since the round's bell, the return gap,
//     the change it caused (the damage) and the move it threw (jab / punch / special), using the same
//     rules as the arena in web/index.html,
//   - the fight's onchain state each time it changes (rounds won, round scores, result, KO),
//   - the contract's own events for the fight (Backed, Snapped, RoundDone, Stoppage, Settled) with tx hashes.
// The arena replays a finished fight from this record (web/index.html, /fight/<tag>/<card>/<index>?replay).
// The onchain result is what pays out; the trade log shows exactly what the arena showed and why.
//
// Runs inside server.js when ROUNDS is set. Read with GET /api/fights and GET /api/fights/<file>.
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { swaps } = require('../swaps');
const { cardBook } = require('./cards');

const DIR = () => path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'fights');
const ABI = [
  'function cardCount() view returns (uint256)',
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function getBridges(uint256) view returns (address, address)',
  'function status(uint256) view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'event Backed(uint256 indexed id, address indexed who, uint8 side, uint256 amount, uint256 shares)',
  'event Snapped(uint256 indexed id, uint8 round, uint8 stage, uint64 t)',
  'event RoundDone(uint256 indexed id, uint8 round, int256 scoreA, int256 scoreB, uint8 winsA, uint8 winsB)',
  'event Settled(uint256 indexed id, uint8 result, bool ko)',
  'event Stoppage(uint256 indexed id, uint8 round, uint8 kind, uint8 second, uint8 loser)',
];
const LEG = 30, BREAK = 60; // KombatRounds: a round is two 30s legs, then a 60s break
const RESULT = ['pending', 'A', 'B', 'refund'];
const b8 = (h) => ethers.toUtf8String(ethers.getBytes(h)).replace(/\0+$/, '');
// One file per fight per contract: fight numbers start again on each redeployed contract, so the tag keeps them apart.
const tagOf = (addr) => String(addr).toLowerCase().slice(2, 8);
const fileOf = (id, rounds) => `${tagOf(rounds)}-${id >> 64n}-${id & ((1n << 64n) - 1n)}.json`;

function save(rec) {
  fs.mkdirSync(DIR(), { recursive: true });
  const f = path.join(DIR(), rec.file);
  fs.writeFileSync(f + '.tmp', JSON.stringify(rec, null, 1));
  fs.renameSync(f + '.tmp', f);
}

// The arena's punch rules (web/index.html tick()), applied to one trade's change in the return gap.
function move(F, d) {
  const KO = F.koLead, ad = Math.abs(d);
  const thr = Math.min(KO / 130, (F.vol || KO) * 0.35);
  if (ad > 0) { F.vol = F.vol ? F.vol * 0.9 + ad * 0.1 : ad; F.nmv = (F.nmv || 0) + 1; }
  if (ad <= thr) return 'jab';
  const big = ad > KO * 0.17 || (F.nmv > 8 && ad > F.vol * 3.5 && ad > KO / 80);
  return big ? 'special' : 'punch';
}

function startRecords({ rounds, rpc = 'https://mainnet.base.org', stockPools, roster, everyMs = 3000, findEveryMs = 9000, log = console.log, provider: prov, contract, book: cards, swapsFn = swaps, leg = LEG, brk = BREAK }) {
  const provider = prov || require('../rpcstats').provider(rpc, 'records');
  const c = contract || new ethers.Contract(rounds, ABI, provider);
  const book = cards || cardBook(rounds, provider);
  // the shared fight board (keeper/board.js): the keeper already reads every card's status and the running fights
  // every couple of seconds, so the recorder reuses those reads instead of asking card by card (tests inject a contract)
  const board = contract ? null : require('./board').fightBoard(rounds, provider, { book });
  let foundAt = 0;
  const live = new Map(); // fight id (bigint) -> { rec, F }
  let busy = false, fails = 0;

  // resume fights that were still running when the server restarted
  try {
    for (const f of fs.readdirSync(DIR())) if (f.endsWith('.json')) {
      const rec = JSON.parse(fs.readFileSync(path.join(DIR(), f), 'utf8'));
      if (!rec.final) live.set(BigInt(rec.id), { rec, F: null });
    }
  } catch (e) { /* no records yet */ }

  async function sidePools(tick, main) {
    let stock = null;
    try {
      const r = (await roster()).find((x) => x.t === tick);
      stock = r && r.addr ? String(r.addr).toLowerCase() : null;
    } catch (e) { /* stock address unknown */ }
    const ids = [main.toLowerCase()]; // one pool per stock: the one the contract scores
    return { stock, ids };
  }

  async function begin(id, card) {
    const [poolA, poolB, tA, tB, , bo, ko] = await c.getCard(card);
    const A = b8(tA), B = b8(tB);
    const [sa, sb] = await Promise.all([sidePools(A, poolA), sidePools(B, poolB)]);
    const br = await book.bridges(Number(card)); // a side quoted in WETH / cbBTC is priced in dollars through its bridge pool
    let kd = false, lk = false; // knockdowns (and mid-round KOs) scored onchain: cards with a KO line on a contract that has them
    try {
      const SP = require('./stoppage');
      const has = SP.cardHasKo({ bo: Number(bo), ko }, await SP.supportsWildcardKnockdowns(rounds, provider)); // wildcards too, on newer contracts
      kd = has && await SP.supportsKnockdowns(rounds, provider);
      lk = has && await SP.supportsMidRoundKo(rounds, provider);
    } catch (e) { /* unknown: replays show no knockdowns */ }
    const rec = {
      id: id.toString(), file: fileOf(id, rounds), card: Number(card), index: Number(id & ((1n << 64n) - 1n)), contract: rounds,
      A, B, poolA: poolA.toLowerCase(), poolB: poolB.toLowerCase(), bo: Number(bo), koLead: Number(ko) / 1e12, kd, lk,
      stocks: { A: sa.stock, B: sb.stock }, watched: { A: sa.ids, B: sb.ids }, bridges: { A: br[0], B: br[1] }, startedAt: new Date().toISOString(), startBlock: await provider.getBlockNumber(),
      rules: 'Arena moves use web/index.html tick(): jab if |gap change| <= min(KO/130, 0.35 x recent avg), special if > 17% of KO or a 3.5x spike, else punch. Each side watches only its scored pool (the card poolA/poolB), the same pool the contract scores.',
      states: [], trades: [], chain: [], final: null,
    };
    log(`[records] recording ${A} vs ${B} fight ${rec.file}`);
    return rec;
  }

  function fightState(rec, f) {
    const s = { round: Number(f.round), stage: Number(f.stage), winsA: Number(f.winsA), winsB: Number(f.winsB),
      result: RESULT[Number(f.result)] || String(f.result), ko: f.ko, bell: Number(f.bell),
      lastA: f.lastA.toString(), lastB: f.lastB.toString(), usdA: Number(f.amtA) / 1e6, usdB: Number(f.amtB) / 1e6 };
    const prev = rec.states[rec.states.length - 1];
    const key = (x) => x && JSON.stringify(Object.keys(x).filter((k) => k !== 'at').sort().map((k) => [k, x[k]]));
    if (key(prev) !== key(s)) rec.states.push({ at: new Date().toISOString(), ...s });
    return s;
  }

  function trades(L, s) {
    const { rec } = L;
    if (!L.F) L.F = { cursor: '', p0: new Map(), ret: [0, 0], gap: 0, round: -1, hasUsd: [false, false] };
    const F = L.F;
    F.koLead = rec.koLead || 0.01;
    const spec = [...rec.watched.A.map((p) => ({ p, k: 0 })), ...rec.watched.B.map((p) => ({ p, k: 1 }))];
    const side = new Map(spec.map((x) => [x.p, x.k]));
    const stockOf = [rec.stocks && rec.stocks.A, rec.stocks && rec.stocks.B];
    const brs = [rec.bridges && rec.bridges.A, rec.bridges && rec.bridges.B];
    const bside = new Map();
    brs.forEach((b, k) => { if (b) bside.set(b, [...(bside.get(b) || []), k]); });
    const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const r = swapsFn([...spec.map((x) => (stockOf[x.k] ? x.p + '~' + stockOf[x.k] : x.p)), ...[...bside.keys()].map((b) => b + '~' + USDC)], F.cursor, 'recorder');
    const first = !F.cursor;
    F.cursor = r.cursor;
    for (const [p, info] of Object.entries(r.pools)) if (info && info.usdq && side.has(p)) F.hasUsd[side.get(p)] = true;
    // each pool's latest price and oracle tick, kept through breaks and pre-bell trades too: a round's moves are
    // measured from the price at its bell, and replays rebuild knockdowns from the same integer ticks the contract reads
    if (!F.lastP) F.lastP = new Map();
    if (!F.tk) F.tk = new Map();
    if (first) {
      for (const [p, info] of Object.entries(r.pools)) if (info && !info.pending) { if (info.p > 0) F.lastP.set(p, info.p); if (Number.isFinite(info.tk)) F.tk.set(p, info.tk); }
      return; // start from now; nothing before the recorder joined
    }
    const bell = s.bell;
    // each side's dollar tick (its pool's tick plus its bridge's, as the contract adds them), or null if unknown
    const dtk = (k) => { const a = F.tk.get(spec.find((x) => x.k === k).p); if (!Number.isFinite(a)) return null; if (!brs[k]) return a; const b = F.tk.get(brs[k]); return Number.isFinite(b) ? a + b : null; };
    for (const e of r.events) {
      if (!(e.p > 0)) continue;
      const prevP = F.lastP.get(e.pool), prevTk = F.tk.get(e.pool);
      F.lastP.set(e.pool, e.p);
      if (Number.isFinite(e.tk)) F.tk.set(e.pool, e.tk);
      const now = Number.isFinite(e.ts) ? e.ts : Date.now() / 1000; // the block's time decides the round, not when the recorder saw it
      const ri = bell ? Math.floor((now - bell) / (2 * leg + brk)) : -1;
      const inRound = bell && now >= bell && ri < rec.bo && now - bell - ri * (2 * leg + brk) < 2 * leg;
      const bs = bside.get(e.pool);
      if (bs) { // a bridge trade: the quote token's dollar price moved; it scales that side's move, no punch of its own
        if (!F.b0) F.b0 = new Map();
        if (!F.b0.has(e.pool)) F.b0.set(e.pool, e.p);
        F.rb = F.rb || [1, 1];
        for (const k of bs) F.rb[k] = e.p / F.b0.get(e.pool);
        // it still moves the dollar ticks the contract reads: replays add these to the trades' own
        if (inRound && ri === F.round && Number.isFinite(e.ts)) (rec.bticks = rec.bticks || []).push({ round: ri + 1, ts: e.ts, tkA: dtk(0), tkB: dtk(1) });
        continue;
      }
      const k = side.get(e.pool);
      if (k === undefined) continue;
      if (inRound && ri !== F.round) {
        // a new round: moves are measured from each pool's price at its bell (the last trade before this one)
        F.round = ri; F.p0 = new Map(); F.b0 = new Map(); F.rb = [1, 1]; F.ret = [0, 0]; F.gap = 0; F.vol = 0; F.nmv = 0;
        for (const x of spec) { const p = x.p === e.pool ? prevP : F.lastP.get(x.p); if (p > 0) F.p0.set(x.p, p); }
        for (const b of bside.keys()) { const p = F.lastP.get(b); if (p > 0) F.b0.set(b, p); }
        // the dollar ticks at the bell, before this round's first trade (replays seed their per-second lead with them)
        const cur = F.tk.get(e.pool);
        if (Number.isFinite(prevTk)) F.tk.set(e.pool, prevTk); else F.tk.delete(e.pool);
        rec.tk0 = rec.tk0 || {};
        rec.tk0[ri + 1] = [dtk(0), dtk(1)];
        if (Number.isFinite(cur)) F.tk.set(e.pool, cur);
      }
      if (!inRound) continue; // only trades inside a round move the fight
      const t = { t: new Date().toISOString(), round: ri + 1,
        side: k ? rec.B : rec.A, pool: e.pool, block: +e.k.split(':')[0], logIndex: +e.k.split(':')[1], tx: e.tx || null,
        ts: Number.isFinite(e.ts) ? e.ts : null, // the block's time: replays put each trade back at this moment in its round
        buy: e.buy, usd: e.usd, price: e.p, stablePool: !!e.usdq };
      {
        const moves = e.usdq || !F.hasUsd[k] || !!brs[k];
        if (!F.p0.has(e.pool)) F.p0.set(e.pool, e.p);
        if (moves) F.ret[k] = (e.p / F.p0.get(e.pool)) * ((F.rb || [1, 1])[k]) - 1; // in dollars when bridged
        const gap = F.ret[0] - F.ret[1], d = gap - F.gap;
        F.gap = gap;
        Object.assign(t, { tkA: dtk(0), tkB: dtk(1), // each side's dollar tick (pool oracle tick) after this trade
          retA: +F.ret[0].toFixed(8), retB: +F.ret[1].toFixed(8), gap: +gap.toFixed(8), damage: +d.toFixed(8),
          move: move(F, d), by: d > 0 ? rec.A : d < 0 ? rec.B : (k ? rec.B : rec.A) });
      }
      rec.trades.push(t);
    }
  }

  async function finish(L, f) {
    const { rec } = L;
    try {
      const logs = await provider.getLogs({ address: rounds, fromBlock: rec.startBlock - 200, toBlock: 'latest', topics: [null, ethers.toBeHex(BigInt(rec.id), 32)] });
      rec.chain = logs.map((l) => {
        const p = c.interface.parseLog(l);
        const args = {};
        if (p) p.fragment.inputs.forEach((inp, i) => { const v = p.args[i]; args[inp.name] = typeof v === 'bigint' ? v.toString() : v; });
        return { event: p ? p.name : l.topics[0], block: l.blockNumber, tx: l.transactionHash, args };
      });
    } catch (e) { rec.chainError = String(e.shortMessage || e.message || e); }
    // a stoppage: how and when, and the stopped round's score (the contract stores none; see keeper/stopinfo.js)
    try {
      const st = await require('./stopinfo').fightStop({ rounds, provider, id: rec.id });
      if (st && st.kind) rec.stop = st;
    } catch (e) { rec.stopError = String(e.shortMessage || e.message || e); }
    rec.final = { result: RESULT[Number(f.result)], winner: Number(f.result) === 1 ? rec.A : Number(f.result) === 2 ? rec.B : null, ko: f.ko, kind: (rec.stop && rec.stop.kind) || '',
      winsA: Number(f.winsA), winsB: Number(f.winsB), settledAt: new Date().toISOString(), trades: rec.trades.length };
    save(rec);
    log(`[records] saved ${rec.A} vs ${rec.B} (${rec.final.result}${f.ko ? ', KO' : ''}) with ${rec.trades.length} trades: ${rec.file}`);
  }

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      // Look for newly staked fights on the live cards only (a retired card can't hold one), every few ticks:
      // wagers open 5 minutes before the bell, so a few seconds' delay never misses a round. Fights already
      // being recorded are followed by id below on every tick.
      // the keeper's fight watch (keeper/watch.js) knows each staked fight the moment its first wager lands (contract
      // events, backup sweep every 10s): the recorder starts on it right away and reads no status of its own
      const W = board && require('./watch').existing(rounds);
      if (W) {
        for (const x of W.staked()) if (Number(x.f.result) === 0 && !live.has(x.id)) live.set(x.id, { rec: await begin(x.id, x.card), F: null });
      } else if (Date.now() - foundAt >= findEveryMs) {
        foundAt = Date.now();
        if (board) {
          const snap = await board.read({ maxAgeMs: 4000 });
          const fresh = snap.cards.filter((k) => k.status && !live.has(k.status.id));
          const fm = fresh.length ? await board.fights(fresh.map((k) => k.status.id), { maxAgeMs: 4000 }) : new Map();
          for (const k of fresh) {
            const f = fm.get(k.status.id.toString());
            if (f && f.amtA + f.amtB > 0n && Number(f.result) === 0) live.set(k.status.id, { rec: await begin(k.status.id, k.i), F: null });
          }
        } else {
          for (const { i: card } of await book.live()) {
            const st = await c.status(card);
            const id = st.id;
            if (live.has(id)) continue;
            const f = await c.getFight(id);
            if (f.amtA + f.amtB > 0n && Number(f.result) === 0) live.set(id, { rec: await begin(id, card), F: null });
          }
        }
      }
      // each fight's state: the watch's copy (re-read on every event the fight emits, and every 10s), else a shared read
      const wf = new Map(W ? W.staked().map((x) => [x.id.toString(), x.f]) : []);
      const miss = [...live.keys()].filter((id) => !wf.has(id.toString()));
      const fl = board && miss.length ? await board.fights(miss, { maxAgeMs: W ? 10000 : 2500 }) : null;
      if (fl) for (const [k, f] of fl) wf.set(k, f);
      for (const [id, L] of live) {
        const f = wf.get(id.toString()) || await c.getFight(id);
        const s = fightState(L.rec, f);
        trades(L, s);
        if (Number(f.result) !== 0) { live.delete(id); await finish(L, f); } else save(L.rec);
      }
      fails = 0;
    } catch (e) {
      fails++;
      if (fails <= 3 || fails % 50 === 0) log('[records] error:', (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false;
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

// Summaries of every saved fight, newest first.
function list() {
  let files = [];
  try { files = fs.readdirSync(DIR()).filter((f) => f.endsWith('.json')); } catch (e) { return []; }
  return files.map((f) => {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(DIR(), f), 'utf8'));
      return { file: f, id: r.id, contract: r.contract, A: r.A, B: r.B, startedAt: r.startedAt, trades: r.trades.length, final: r.final };
    } catch (e) { return null; }
  }).filter(Boolean).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}
// One saved record as JSON text. <tag>-<card>-<index>.json falls back to the older <card>-<index>.json when that
// record is from the same contract, so links to fights recorded before the tag was added still find them.
function read(file) {
  const m = /^(?:([0-9a-f]{6})-)?(\d+)-(\d+)\.json$/.exec(String(file));
  if (!m) return null;
  try { return fs.readFileSync(path.join(DIR(), file), 'utf8'); } catch (e) { /* try the older name */ }
  if (!m[1]) return null;
  try {
    const body = fs.readFileSync(path.join(DIR(), `${m[2]}-${m[3]}.json`), 'utf8');
    return tagOf(JSON.parse(body).contract) === m[1] ? body : null;
  } catch (e) { return null; }
}

module.exports = { startRecords, list, read, move, fileOf, ABI };
