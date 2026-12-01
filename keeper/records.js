// Fight records: a permanent, auditable log of every real-money KombatRounds fight.
//
// For each fight with USDC staked, this saves to DATA_DIR/fights/<card>-<index>.json:
//   - the card (tickers, the pools the contract scores, best of, KO line) and the round schedule,
//   - every swap the arena used during the rounds, in arrival order: block, log index, tx hash, pool, buy/sell, size,
//     price, and what it did in the arena: each side's return since the round's bell, the return gap,
//     the change it caused (the damage) and the move it threw (jab / punch / special), using the same
//     rules as the arena in web/index.html,
//   - the fight's onchain state each time it changes (rounds won, round scores, result, KO),
//   - the contract's own events for the fight (Backed, Snapped, RoundDone, Settled) with tx hashes.
// The onchain result is what pays out; the trade log shows exactly what the arena showed and why.
//
// Runs inside server.js when ROUNDS is set. Read with GET /api/fights and GET /api/fights/<file>.
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { swaps } = require('../swaps');

const DIR = () => path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'fights');
const ABI = [
  'function cardCount() view returns (uint256)',
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function status(uint256) view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'event Backed(uint256 indexed id, address indexed who, uint8 side, uint256 amount, uint256 shares)',
  'event Snapped(uint256 indexed id, uint8 round, uint8 stage, uint64 t)',
  'event RoundDone(uint256 indexed id, uint8 round, int256 scoreA, int256 scoreB, uint8 winsA, uint8 winsB)',
  'event Settled(uint256 indexed id, uint8 result, bool ko)',
];
const LEG = 30, BREAK = 60; // KombatRounds: a round is two 30s legs, then a 60s break
const RESULT = ['pending', 'A', 'B', 'refund'];
const b8 = (h) => ethers.toUtf8String(ethers.getBytes(h)).replace(/\0+$/, '');
const fileOf = (id) => `${id >> 64n}-${id & ((1n << 64n) - 1n)}.json`;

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

function startRecords({ rounds, rpc = 'https://mainnet.base.org', stockPools, roster, everyMs = 3000, log = console.log, provider: prov, contract, swapsFn = swaps, leg = LEG, brk = BREAK }) {
  const provider = prov || new ethers.JsonRpcProvider(rpc, 8453, { staticNetwork: true });
  const c = contract || new ethers.Contract(rounds, ABI, provider);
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
    let stock = null, list = [];
    try {
      const r = (await roster()).find((x) => x.t === tick);
      stock = r && r.addr ? String(r.addr).toLowerCase() : null;
      const sp = await stockPools(tick);
      list = (sp.pools || []).map((p) => p.id);
    } catch (e) { /* main pool only */ }
    const ids = [main.toLowerCase(), ...list.filter((x) => x !== main.toLowerCase())].slice(0, 8);
    return { stock, ids };
  }

  async function begin(id, card) {
    const [poolA, poolB, tA, tB, , bo, ko] = await c.getCard(card);
    const A = b8(tA), B = b8(tB);
    const [sa, sb] = await Promise.all([sidePools(A, poolA), sidePools(B, poolB)]);
    const rec = {
      id: id.toString(), file: fileOf(id), card: Number(card), index: Number(id & ((1n << 64n) - 1n)), contract: rounds,
      A, B, poolA: poolA.toLowerCase(), poolB: poolB.toLowerCase(), bo: Number(bo), koLead: Number(ko) / 1e12,
      stocks: { A: sa.stock, B: sb.stock }, watched: { A: sa.ids, B: sb.ids }, startedAt: new Date().toISOString(), startBlock: await provider.getBlockNumber(),
      rules: 'Arena moves use web/index.html tick(): jab if |gap change| <= min(KO/130, 0.35 x recent avg), special if > 17% of KO or a 3.5x spike, else punch. Price moves come from stablecoin-quoted pools; other pools still count as trades.',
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
    const r = swapsFn(spec.map((x) => (stockOf[x.k] ? x.p + '~' + stockOf[x.k] : x.p)), F.cursor);
    const first = !F.cursor;
    F.cursor = r.cursor;
    for (const [p, info] of Object.entries(r.pools)) if (info && info.usdq) F.hasUsd[side.get(p)] = true;
    if (first) return; // start from now; nothing before the recorder joined
    const bell = s.bell;
    for (const e of r.events) {
      const k = side.get(e.pool);
      if (k === undefined || !(e.p > 0)) continue;
      const now = Date.now() / 1000;
      const ri = bell ? Math.floor((now - bell) / (2 * leg + brk)) : -1;
      const inRound = bell && now >= bell && ri < rec.bo && now - bell - ri * (2 * leg + brk) < 2 * leg;
      if (inRound && ri !== F.round) { F.round = ri; F.p0 = new Map(); F.ret = [0, 0]; F.gap = 0; F.vol = 0; F.nmv = 0; }
      if (!inRound) continue; // only trades inside a round move the fight
      const t = { t: new Date().toISOString(), round: ri + 1,
        side: k ? rec.B : rec.A, pool: e.pool, block: +e.k.split(':')[0], logIndex: +e.k.split(':')[1], tx: e.tx || null,
        buy: e.buy, usd: e.usd, price: e.p, stablePool: !!e.usdq };
      {
        const moves = e.usdq || !F.hasUsd[k];
        if (!F.p0.has(e.pool)) F.p0.set(e.pool, e.p);
        if (moves) F.ret[k] = e.p / F.p0.get(e.pool) - 1;
        const gap = F.ret[0] - F.ret[1], d = gap - F.gap;
        F.gap = gap;
        Object.assign(t, { retA: +F.ret[0].toFixed(8), retB: +F.ret[1].toFixed(8), gap: +gap.toFixed(8), damage: +d.toFixed(8),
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
    rec.final = { result: RESULT[Number(f.result)], winner: Number(f.result) === 1 ? rec.A : Number(f.result) === 2 ? rec.B : null, ko: f.ko,
      winsA: Number(f.winsA), winsB: Number(f.winsB), settledAt: new Date().toISOString(), trades: rec.trades.length };
    save(rec);
    log(`[records] saved ${rec.A} vs ${rec.B} (${rec.final.result}${f.ko ? ', KO' : ''}) with ${rec.trades.length} trades: ${rec.file}`);
  }

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const n = Number(await c.cardCount());
      for (let card = 0; card < n; card++) {
        const st = await c.status(card);
        const id = st.id;
        if (live.has(id)) continue;
        const f = await c.getFight(id);
        if (f.amtA + f.amtB > 0n && Number(f.result) === 0) live.set(id, { rec: await begin(id, card), F: null });
      }
      for (const [id, L] of live) {
        const f = await c.getFight(id);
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
function read(file) {
  if (!/^\d+-\d+\.json$/.test(file)) return null;
  try { return fs.readFileSync(path.join(DIR(), file), 'utf8'); } catch (e) { return null; }
}

module.exports = { startRecords, list, read, move, ABI };
