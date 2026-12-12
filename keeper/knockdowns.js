// Knockdown dry run: how often would knockdowns, TKOs and one-hit KOs happen on the live cards?
//
// Every minute this reads each live card's pools the way KombatRounds would score knockdowns: the pool oracle's
// tickCumulative at every second of the last whole minute (one `observe` call per pool, plus the bridge pool for
// a WETH- or cbBTC-quoted side), turned into each side's dollar tick per second, and the lead of A over B.
// It keeps the last 24 hours of those per-second leads, so GET /api/knockdowns can replay them under any
// thresholds (?kd=33&one=75&up=5&count=10, in % of the card's KO lead and seconds) before the contract is changed.
// Nothing here touches a fight or sends a transaction.
//
// Runs inside server.js when ROUNDS is set (KD_COUNTER=off disables it). Cards with no KO lead (wildcards) are
// measured against KD_KO_BPS (default 10 = 0.10%) so their numbers are comparable, and flagged noKo.
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { cardBook } = require('./cards');
const KD = require('../web/knockdown');

const POOL_ABI = ['function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  'function token0() view returns (address)', 'function token1() view returns (address)'];
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const QUOTES = new Set([USDC, '0x4200000000000000000000000000000000000006', '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf']); // USDC, WETH, cbBTC
const KEEP_MIN = 24 * 60; // minutes kept per card
const FILE = () => path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'knockdowns.json');

const store = { cards: {} }; // card index -> { A, B, ko, noKo, minutes: [{ t, lead: [60 ticks] }] }
let status = { on: false, lastAt: null, lastError: '', scanned: 0 };

/** Which way a pool's tick has to be turned so that up = the stock (or, for a bridge, its non-USDC token) got dearer. */
async function orient(prov, pool, bridge) {
  const c = new ethers.Contract(pool, POOL_ABI, prov);
  const [t0, t1] = (await Promise.all([c.token0(), c.token1()])).map((a) => a.toLowerCase());
  if (bridge) return t0 === USDC; // the bridge prices the quote token in USDC: inverted when USDC is token0
  return QUOTES.has(t0) && !QUOTES.has(t1); // the stock is token1: the contract negates the tick (inv = true)
}

/** Per-second ticks over the minute [M, M + 60), read at block `tag` whose timestamp is `ts`. */
async function readMinute(prov, pool, inv, M, ts, tag) {
  const q = [];
  for (let i = 0; i <= 60; i++) q.push(ts - (M + i));
  const c = new ethers.Contract(pool, POOL_ABI, prov);
  const [tc] = await c.observe(q, { blockTag: tag });
  const s = KD.perSecond(tc.map((x) => BigInt(x)));
  return inv ? s.map((x) => -x) : s;
}

function startKnockdowns({ rounds, rpc = 'https://mainnet.base.org', provider: prov, book: cards, everyMs = 15000, log = console.log, defaultKo = null } = {}) {
  const provider = prov || require('../rpcstats').provider(rpc, 'kd-counter');
  const book = cards || cardBook(rounds, provider);
  const fallbackKo = BigInt(Math.round((defaultKo ?? (Number(process.env.KD_KO_BPS) > 0 ? Number(process.env.KD_KO_BPS) : 10)) * 1e8));
  const sides = new Map(); // card -> { pools: [[pool, inv], ...] per side }
  const last = new Map(); // card -> last minute scanned
  let busy = false, savedAt = 0, fails = 0;
  status.on = true;
  try { Object.assign(store, JSON.parse(fs.readFileSync(FILE(), 'utf8'))); } catch (e) { /* first run */ }

  async function sideOf(k) {
    if (sides.has(k.i)) return sides.get(k.i);
    const br = await book.bridges(k.i);
    const s = [];
    for (const [pool, bridge] of [[k.poolA, br[0]], [k.poolB, br[1]]]) {
      const legs = [[pool, await orient(provider, pool, false)]];
      if (bridge) legs.push([bridge, await orient(provider, bridge, true)]);
      s.push(legs);
    }
    sides.set(k.i, s);
    return s;
  }

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      // nothing new to scan until a new minute is over: only then ask for the head block (was every 15s)
      const M0 = Math.floor((Date.now() / 1000 - 4) / 60) * 60 - 60;
      if ((await book.live()).every((k) => (last.get(k.i) || 0) >= M0)) return;
      const b = await provider.getBlock('latest');
      const ts = Number(b.timestamp), tag = b.number;
      const M = Math.floor((ts - 2) / 60) * 60 - 60; // the last whole minute, with a couple of seconds of slack
      for (const k of await book.live()) {
        if ((last.get(k.i) || 0) >= M) continue;
        last.set(k.i, M);
        const sd = await sideOf(k);
        const dollar = [];
        for (const legs of sd) {
          const parts = await Promise.all(legs.map(([p, inv]) => readMinute(provider, p, inv, M, ts, tag)));
          dollar.push(parts[0].map((v, i) => parts.reduce((s, x) => s + x[i], 0)));
        }
        const lead = dollar[0].map((v, i) => v - dollar[1][i]);
        const ko = k.ko > 0n ? k.ko : fallbackKo;
        const key = `${rounds.toLowerCase()}:${k.i}`;
        const C = (store.cards[key] ||= { card: k.i, A: k.A, B: k.B, bo: k.bo, minutes: [] });
        Object.assign(C, { ko: Number(ko), noKo: !(k.ko > 0n) });
        if (!C.minutes.length || C.minutes[C.minutes.length - 1].t < M) C.minutes.push({ t: M, lead });
        if (C.minutes.length > KEEP_MIN) C.minutes.splice(0, C.minutes.length - KEEP_MIN);
        status.scanned++;
      }
      status.lastAt = new Date().toISOString();
      status.lastError = '';
      fails = 0;
      if (Date.now() - savedAt > 5 * 60 * 1000) {
        savedAt = Date.now();
        try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE() + '.tmp', JSON.stringify(store)); fs.renameSync(FILE() + '.tmp', FILE()); } catch (e) { /* stats only */ }
      }
    } catch (e) {
      fails++;
      status.lastError = String((e && (e.shortMessage || e.message)) || e);
      if (fails <= 3 || fails % 100 === 0) log('[knockdowns] error:', status.lastError);
    } finally {
      busy = false;
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

const pct = (v, d) => (Number.isFinite(+v) && +v > 0 ? +v : d);

/** Replays the kept minutes under the given thresholds. q: { kd, one, up } in % of KO, count in seconds, hours. */
function report(q = {}, data = store) {
  const rules = { kd: Math.round(pct(q.kd, 33) * 100), one: Math.round(pct(q.one, 75) * 100), up: Math.round(pct(q.up, 5) * 100), count: Math.round(pct(q.count, 10)) };
  const since = Date.now() / 1000 - pct(q.hours, 24) * 3600;
  const out = [];
  for (const C of Object.values(data.cards || {})) {
    const mins = C.minutes.filter((m) => m.t >= since);
    const n = { minutes: mins.length, knockdowns: 0, gotUp: 0, tko: 0, oneHitKo: 0, savedByBell: 0, endedEarly: 0 };
    const swings = [], examples = [];
    for (const m of mins) {
      const r = KD.scan(m.lead, C.ko, rules, true);
      for (const e of r.events) {
        if (e.kind === 'down') n.knockdowns++;
        else if (e.kind === 'up') n.gotUp++;
        else if (e.kind === 'tko') n.tko++;
        else if (e.kind === 'out') n.oneHitKo++;
        else if (e.kind === 'bell') n.savedByBell++;
      }
      if (r.end) { n.endedEarly++; if (examples.length < 10) examples.push({ minute: new Date(m.t * 1000).toISOString(), ...r.end, by: r.end.winner === 'a' ? C.A : C.B }); }
      let big = 0;
      for (let i = 1; i < m.lead.length; i++) big = Math.max(big, Math.abs(m.lead[i] - m.lead[i - 1]));
      swings.push(big * 1e8 / C.ko); // biggest one-second swing, as a share of the KO lead
    }
    swings.sort((a, b) => a - b);
    const at = (p) => (swings.length ? +(swings[Math.min(swings.length - 1, Math.floor(p * swings.length))] * 100).toFixed(1) : null);
    out.push({ card: C.card, fight: `${C.A} vs ${C.B}`, bo: C.bo, koBps: C.ko / 1e8, noKo: !!C.noKo, ...n,
      roundsEndingEarlyPct: mins.length ? +((100 * n.endedEarly) / mins.length).toFixed(1) : null,
      biggestOneSecondSwingPctOfKo: { median: at(0.5), p90: at(0.9), p99: at(0.99), max: at(1) }, examples });
  }
  return { rules: { knockdownPctOfKo: rules.kd / 100, oneHitPctOfKo: rules.one / 100, getUpPctOfKo: rules.up / 100, countSeconds: rules.count, knockdownWithinS: 1, oneHitWithinS: 2 },
    note: 'Each scanned minute is treated like one scoring round. roundsEndingEarlyPct = share of rounds a TKO or one-hit KO would have ended.', status, cards: out };
}

module.exports = { startKnockdowns, report, orient, _store: store };
