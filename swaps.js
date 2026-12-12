// Every swap in the pools a fight is watching, straight from Base logs, so the arena can throw one
// punch per real trade. Handles Uniswap v3 / Aerodrome Slipstream pools (by address), Uniswap v2 /
// Aerodrome v2 pools (by address, Sync+Swap), and Uniswap v4 pools (by 32-byte pool id, logged by
// the v4 PoolManager).
//
// GET /api/swaps?pools=<addr|poolId>,…&after=<cursor>[&wait=<seconds>]
//   -> { cursor, head, live, pools: { id: { p, sym, kind, rate } }, events: [{ pool, k, p, usd, buy }] }
// With wait, the reply is held until a new trade lands in one of the pools (long polling), so trades reach the
// browser as soon as the server has them. The server gets them from an Alchemy websocket subscription when it
// can (see "websocket" below), else by polling getLogs every 2s. GET /api/swaps/status shows which.
// p is the stock's price in the pool's quote token (relative moves are what matter; null for a v4
// pool until its first swap), usd is the trade size when the quote is USDC, buy = the trade bought
// the stock, rate = swaps seen in the last minute.
// mainnet.base.org is shared with the keepers and is rate limited, so the feed rotates across several
// public Base endpoints (BASE_RPC first when set) and rests any endpoint that errors.
const RPCS = [...new Set([process.env.BASE_RPC, 'https://base-rpc.publicnode.com', 'https://base.llamarpc.com',
  'https://base.drpc.org', 'https://1rpc.io/base', 'https://base.meowrpc.com', 'https://mainnet.base.org'].filter(Boolean))];
const rest = new Map(); // url -> resting until (ms)
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';
const POOL_MANAGER = '0x498581ff718922c3f8e6a244956af099b2652b2b'; // Uniswap v4 on Base
const T_SWAP3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'; // Swap(address,address,int256,int256,uint160,uint128,int24)
const T_SWAP_PCS = '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83'; // PancakeSwap v3: Swap(...,uint128,uint128), same first words
const T_SWAP4 = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f'; // Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)
const T_SYNC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1'; // Sync(uint112,uint112)
const T_SWAP2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822'; // Swap(address,uint256,uint256,uint256,uint256,address)
const T_SYNC_AERO = '0xcf2aa50876cdfbb541206f89af0ee78d44a2abf8d328e37fa4917f982149848a'; // Aerodrome v2: Sync(uint256,uint256)
const T_SWAP_AERO = '0xb3e2773606abfd36b5bd91394b3a54d1398336c65005baf7bf7a05efeffaf75b'; // Aerodrome v2: Swap(address,address,uint256,uint256,uint256,uint256)

let rid = 0;
const RS = require('./rpcstats');
async function rpc1(url, method, params, who = 'trade-feed') {
  RS.note(url, who, method, 1, params);
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }), signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  if (j.result === undefined) throw new Error('empty result');
  return j.result;
}
async function rpc(method, params, who) {
  let last;
  for (let n = 0; n < RPCS.length; n++) {
    const url = RPCS[n]; // always the preferred endpoint first (BASE_RPC when set); public ones are fallback only
    if ((rest.get(url) || 0) > Date.now()) continue;
    try { const r = await rpc1(url, method, params, who); health.rpc = url; return r; } catch (e) {
      // a reverted eth_call is an answer, not an endpoint failure
      if (method === 'eth_call' && /revert|execution/i.test(String(e.message))) throw e;
      last = `${new URL(url).host}: ${e.message || e}`;
      rest.set(url, Date.now() + (url === process.env.BASE_RPC ? 5000 : 30000));
    }
  }
  throw new Error(last || 'all Base RPC endpoints resting');
}
const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
const word = (hex, i) => hex.slice(2 + 64 * i, 2 + 64 * (i + 1));
const sInt = (w) => { const v = BigInt('0x' + w); return v >= 1n << 255n ? v - (1n << 256n) : v; };
const Q96 = 2 ** 96;
const isV4 = (id) => id.length === 66;

const pools = new Map(); // id -> { seen, ready, kind, stock0, quote, p, sym, events: [], times: [] }
// An RPC's newest block is often not in its log index yet (and load-balanced nodes disagree), so a getLogs
// on the head silently returns nothing and those swaps were lost for good. Each poll now stops LAG blocks
// short of the head and re-reads the last OVERLAP blocks, skipping swaps already seen.
// Base makes a block every 200ms, so a poll can cover several CHUNKs of blocks when it has fallen behind.
const LAG = 1, OVERLAP = 8, CHUNK = 200, CHUNKS = 5;
const SAFETY_MS = Math.max(5000, +process.env.SWAPS_SAFETY_MS || 30000); // getLogs safety poll while the websocket is live
const TSREF_MS = 5 * 60 * 1000;
const MISS_BLOCKS = 25; // a trade this many blocks (5s) old that only the safety poll saw was missed by the socket
// Event sequence numbers start at this server's boot time in ms, so a cursor a browser kept from the previous server
// (always below it) is recognised after a deploy or restart and the browser simply picks up from here.
const SEQ0 = Date.now();
let seq = SEQ0;
let head = 0, from = 0, busy = false, timer = null, lastErr = '', errs = 0, lastLog = 0, polledAt = 0;
// Block timestamps: every swap carries the real timestamp of its block (read from the chain, never assumed from a
// block interval), so the arena can place each price change at the moment the pool's oracle saw it: the same clock
// the contract scores rounds on. `now` in each reply is the chain's clock, so the browser can line its clock up.
let tsRef = null, rate = null; // rate: measured seconds per block
const bTs = new Map();
const est = (n) => (tsRef ? tsRef.ts + (n - tsRef.n) * (rate || 0.2) : Math.floor(Date.now() / 1000));
const chainNow = () => (tsRef ? tsRef.ts + (Date.now() - tsRef.at) / 1000 : Date.now() / 1000);
async function blockTs(n, hint) {
  if (hint) { const t = parseInt(hint, 16); if (t > 0) return t; }
  if (bTs.has(n)) return bTs.get(n);
  try {
    const b = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), false], 'trade-feed block times');
    const t = b && b.timestamp ? parseInt(b.timestamp, 16) : 0;
    if (t > 0) { bTs.set(n, t); if (bTs.size > 800) bTs.delete(bTs.keys().next().value); return t; }
  } catch (e) { /* estimate below */ }
  return est(n);
}
const health = { rpc: '', okAt: 0, errs: 0, lastErr: '', head: 0, logs: 0 };

const STABLES = [USDC, '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca']; // USDC, USDbC
async function setup(id, P) {
  // which token is the stock (given by the caller, else DexScreener's base token), and what kind of pool is this?
  const d = await (await fetch(`https://api.dexscreener.com/latest/dex/pairs/base/${id}`, { signal: AbortSignal.timeout(6000) })).json();
  const pair = (d.pairs || [d.pair]).filter(Boolean)[0];
  if (!pair) throw new Error('unknown pool');
  const b0 = pair.baseToken.address.toLowerCase(), q0 = String((pair.quoteToken || {}).address || '').toLowerCase();
  // the caller names the priced token, or (for a bridge pool such as WETH/USDC) the stablecoin it is priced in
  const base = P.stock && STABLES.includes(P.stock) ? (b0 === P.stock ? q0 : b0) : P.stock && q0 === P.stock ? q0 : b0;
  P.sym = base === b0 ? pair.baseToken.symbol : (pair.quoteToken || {}).symbol;
  if (isV4(id)) {
    // v4 sorts currencies by address; native ETH is address(0)
    let quote = base === b0 ? q0 : b0;
    const q = quote === WETH ? '0x0000000000000000000000000000000000000000' : quote;
    P.kind = 'v4'; P.stock0 = BigInt(base) < BigInt(q); P.quote = quote; P.p = null;
    P.ready = true;
    return;
  }
  const t0 = '0x' + word(await call(id, '0x0dfe1681'), 0).slice(24); // token0()
  const t1 = '0x' + word(await call(id, '0xd21220a7'), 0).slice(24); // token1()
  P.stock0 = t0 === base;
  P.quote = P.stock0 ? t1 : t0;
  try { // slot0() exists on v3/CL pools
    const s = await call(id, '0x3850c7bd');
    P.kind = 'v3';
    P.p = price3(BigInt('0x' + word(s, 0)), P);
    P.tk = stockTick(sInt(word(s, 1)), P);
  } catch (e) { // v2: getReserves()
    const s = await call(id, '0x0902f1ac');
    P.kind = 'v2';
    P.p = price2(BigInt('0x' + word(s, 0)), BigInt('0x' + word(s, 1)), P);
  }
  P.ready = true;
}
// raw quote-per-stock ratio (token decimals are a constant factor, so relative moves are exact)
function price3(sqrtP, P) { const r = (Number(sqrtP) / Q96) ** 2; return P.stock0 ? r : 1 / r; }
// the pool's tick turned so that up = the stock got dearer (the contract negates it the same way for inverted pools)
function stockTick(t, P) { const n = Number(t); return P.stock0 ? n : -n; }
function price2(r0, r1, P) { const a = Number(r0), b = Number(r1); return P.stock0 ? b / a : a / b; }

async function getLogs(filter) {
  return rpc('eth_getLogs', [filter]);
}
const TOPICS23 = [T_SWAP3, T_SWAP_PCS, T_SYNC, T_SWAP2, T_SYNC_AERO, T_SWAP_AERO];
const readyIds = () => [...pools.keys()].filter((a) => pools.get(a).ready);

// Turns Swap / Sync logs (from a getLogs poll or the websocket, in any mix and any order of arrival) into trades.
// A trade already delivered is skipped, and a pool's current price only moves forward (an old log read late by a
// catch-up poll never rolls it back). Returns the trades that were new.
const pend = new Map(); // v2: a Swap follows its Sync in the same tx, possibly in the next websocket message
async function ingest(logs) {
  logs = logs.filter((l) => l && !l.removed && l.topics && l.topics.length)
    .sort((x, y) => parseInt(x.blockNumber, 16) - parseInt(y.blockNumber, 16) || parseInt(x.logIndex, 16) - parseInt(y.logIndex, 16));
  const tsOf = new Map(); // each block's real timestamp (from the log when the RPC includes it, else the block)
  for (const l of logs) { const n = parseInt(l.blockNumber, 16); if (!tsOf.has(n)) tsOf.set(n, await blockTs(n, l.blockTimestamp)); }
  const out = [];
  for (const l of logs) {
    const a = l.topics[0] === T_SWAP4 ? String(l.topics[1]).toLowerCase() : String(l.address).toLowerCase(), P = pools.get(a);
    if (!P || !P.ready) continue;
    const n = parseInt(l.blockNumber, 16), li = parseInt(l.logIndex, 16), k = n + ':' + li, ts = tsOf.get(n);
    const order = n * 1e5 + li, newer = order > (P.at || 0);
    if (n > head) head = n;
    if (l.topics[0] === T_SWAP3 || l.topics[0] === T_SWAP_PCS || l.topics[0] === T_SWAP4) {
      if (P.keys.has(k)) continue;
      const a0 = sInt(word(l.data, 0)), a1 = sInt(word(l.data, 1));
      const p = price3(BigInt('0x' + word(l.data, 2)), P);
      const tk = l.topics[0] !== T_SWAP4 ? stockTick(sInt(word(l.data, 4)), P) : P.tk;
      if (newer) { P.p = p; P.tk = tk; P.at = order; }
      // v3 amounts are the pool's deltas (+ = pool received); v4 amounts are the swapper's (- = swapper paid)
      const stockAmt = P.stock0 ? a0 : a1, quoteAmt = P.stock0 ? a1 : a0;
      const stockIn = P.kind === 'v4' ? stockAmt < 0n : stockAmt > 0n; // stock went into the pool = someone sold it
      const e = { pool: a, k, ts, tx: l.transactionHash, p, tk, buy: !stockIn, usd: STABLES.includes(P.quote) ? Math.abs(Number(quoteAmt)) / 1e6 : null, usdq: STABLES.includes(P.quote) };
      if (push(P, e)) out.push(e);
    } else if (l.topics[0] === T_SYNC || l.topics[0] === T_SYNC_AERO) {
      if (P.keys.has(k)) continue;
      const p = price2(BigInt('0x' + word(l.data, 0)), BigInt('0x' + word(l.data, 1)), P);
      if (newer) { P.p = p; P.at = order; }
      pend.set(l.transactionHash + a, { pool: a, k, ts, tx: l.transactionHash, p });
      if (pend.size > 2000) pend.delete(pend.keys().next().value);
    } else {
      const e0 = pend.get(l.transactionHash + a);
      if (!e0) continue;
      pend.delete(l.transactionHash + a);
      const in0 = BigInt('0x' + word(l.data, 0)), in1 = BigInt('0x' + word(l.data, 1));
      const out0 = BigInt('0x' + word(l.data, 2)), out1 = BigInt('0x' + word(l.data, 3));
      const stockIn = P.stock0 ? in0 > 0n : in1 > 0n;
      const q = P.stock0 ? in1 + out1 : in0 + out0;
      const e = { ...e0, buy: !stockIn, usd: STABLES.includes(P.quote) ? Number(q) / 1e6 : null, usdq: STABLES.includes(P.quote) };
      if (push(P, e)) out.push(e);
    }
  }
  if (out.length) notify();
  return out;
}

// getLogs over the blocks since the last poll. With the websocket live this is the safety net (every SAFETY_MS, and
// right after each (re)subscribe to backfill whatever happened while the socket was down); without it, the feed.
async function poll(why = 'poll') {
  if (busy) return;
  busy = true;
  polledAt = Date.now();
  if (why !== 'safety') W.backfill = false;
  try {
    const h = parseInt(await rpc('eth_blockNumber', []), 16);
    if (h > head) head = h;
    // the chain clock reference: Base's block rate is steady, so re-reading it every 5 minutes is plenty (was 30s)
    if (!tsRef || Date.now() - tsRef.at > TSREF_MS) {
      try {
        const [b, o] = await Promise.all([rpc('eth_getBlockByNumber', ['0x' + h.toString(16), false]), rpc('eth_getBlockByNumber', ['0x' + (h - 600).toString(16), false])]);
        if (b && b.timestamp) {
          tsRef = { n: h, ts: parseInt(b.timestamp, 16), at: Date.now() };
          if (o && o.timestamp) rate = (tsRef.ts - parseInt(o.timestamp, 16)) / 600;
        }
      } catch (e) { /* keep the old reference */ }
    }
    if (!from) from = h - 3;
    const ready = readyIds();
    const addrs = ready.filter((a) => !isV4(a)), ids = ready.filter(isV4);
    let late = 0, got = 0;
    for (let c = 0; c < CHUNKS; c++) {
      const to = Math.min(h - LAG, from + CHUNK), lo = Math.max(1, Math.min(from, to + 1) - OVERLAP);
      if (lo > to) break;
      const range = { fromBlock: '0x' + lo.toString(16), toBlock: '0x' + to.toString(16) };
      const [l23, l4] = await Promise.all([
        addrs.length ? getLogs({ ...range, address: addrs, topics: [TOPICS23] }) : [],
        ids.length ? getLogs({ ...range, address: POOL_MANAGER, topics: [T_SWAP4, ids] }) : [],
      ]);
      got += l23.length + l4.length;
      const fresh = await ingest([...l23, ...l4]);
      // a trade the socket should have delivered long ago: count it, and reconnect if the socket has gone quiet
      if (why === 'safety') late += fresh.filter((e) => +e.k.split(':')[0] < h - MISS_BLOCKS).length;
      from = Math.max(from, to + 1);
      if (to >= h - LAG) break;
    }
    if (late && wsLive()) {
      W.missed += late;
      console.log(`[swaps] safety poll found ${late} trade(s) the websocket never delivered; reconnecting it`);
      wsRestart('missed trades');
    }
    lastErr = '';
    Object.assign(health, { okAt: Date.now(), head, logs: health.logs + got });
  } catch (e) {
    lastErr = String(e.message || e);
    errs++;
    Object.assign(health, { errs, lastErr });
    if (Date.now() - lastLog > 60000) { lastLog = Date.now(); console.log(`[swaps] RPC error (${errs} so far; set BASE_RPC to a dedicated Base endpoint, e.g. a free Alchemy key, if this repeats): ${lastErr}`); }
  } finally {
    busy = false;
  }
}
function push(P, e) {
  if (P.keys.has(e.k)) return false; // already delivered (by the socket, or an earlier, overlapping poll)
  P.keys.add(e.k); P.keyQ.push(e.k); if (P.keyQ.length > 4000) P.keys.delete(P.keyQ.shift());
  e.s = ++seq;
  P.events.push(e); if (P.events.length > 600) P.events.splice(0, P.events.length - 600);
  const t = Date.now(); P.times.push(t); while (P.times.length && t - P.times[0] > 60000) P.times.shift();
  return true;
}

// ---- websocket: Alchemy pushes each Swap log the moment its block lands (eth_subscribe "logs") ----
// One socket for all watched pools (one subscription for the v2/v3 pools, one for v4 pool ids). If it drops it
// reconnects with backoff, resubscribes and backfills the gap with one getLogs; while it is down the 2s polling
// above carries the feed. A keepalive every 15s restarts a socket that has silently stalled, and the 30s safety
// poll restarts it if it ever misses a trade. BASE_WSS sets the socket URL (wss://…), or "off"; unset, it is
// derived from BASE_RPC for Alchemy and QuickNode URLs (same host and key, wss://). No URL = polling only.
const WSS = (() => {
  const v = (process.env.BASE_WSS || '').trim();
  if (v === 'off') return null;
  if (/^wss?:\/\//.test(v)) return v;
  try {
    const u = new URL(process.env.BASE_RPC || '');
    if (u.protocol === 'https:' && /(^|\.)(alchemy\.com|quiknode\.pro)$/.test(u.hostname)) { u.protocol = 'wss:'; return u.toString(); }
  } catch (e) { /* no BASE_RPC */ }
  return null;
})();
const W = { sock: null, open: false, subs: [], key: null, subbing: false, backfill: false, calls: new Map(), rid: 0, retry: 1000, timer: null, ping: null,
  since: 0, msgs: 0, drops: 0, missed: 0, lastErr: '', lastMsgAt: 0, connects: 0 };
const wsLive = () => W.open && W.key !== null;
function wsImpl() {
  if (globalThis.WebSocket) return globalThis.WebSocket; // Node 22+
  try { return require('ws'); } catch (e) { return null; } // older Node: ethers ships the ws package
}
function wsStart() {
  if (!WSS || W.sock || W.timer || !pools.size) return;
  const WS = wsImpl();
  if (!WS) { W.lastErr = 'no WebSocket support in this Node'; return; }
  let s;
  try { s = new WS(WSS); } catch (e) { W.lastErr = String(e.message || e); return wsAgain(); }
  W.sock = s;
  const opening = setTimeout(() => { if (W.sock === s && !W.open) wsRestart('connect timed out'); }, 10000);
  s.onopen = () => {
    if (W.sock !== s) return;
    clearTimeout(opening);
    Object.assign(W, { open: true, since: Date.now(), key: null, subs: [] });
    W.connects++;
    W.ping = setInterval(wsPing, 15000);
    wsSync();
  };
  s.onmessage = (m) => { if (W.sock === s) wsMsg(m.data); };
  s.onerror = (e) => { if (W.sock === s) W.lastErr = String((e && (e.message || (e.error && e.error.message))) || 'socket error'); };
  s.onclose = () => { clearTimeout(opening); if (W.sock === s) wsDrop(W.lastErr || 'closed'); };
}
// forget the socket (and fail its open calls); the caller decides whether to reconnect
function wsForget() {
  const s = W.sock;
  W.sock = null;
  const was = W.open;
  Object.assign(W, { open: false, key: null, subs: [], subbing: false });
  clearInterval(W.ping); W.ping = null;
  for (const [, c] of W.calls) { clearTimeout(c.t); c.reject(new Error('socket closed')); }
  W.calls.clear();
  try { if (s) s.close(); } catch (e) { /* already closed */ }
  return was;
}
function wsAgain() {
  if (W.timer || !pools.size) return;
  W.timer = setTimeout(() => { W.timer = null; wsStart(); }, W.retry);
  W.retry = Math.min(W.retry * 2, 60000);
}
function wsDrop(why) {
  if (wsForget()) { W.drops++; console.log(`[swaps] websocket dropped (${why}); polling every 2s until it reconnects`); }
  wsAgain();
}
const wsRestart = (why) => { W.lastErr = why; wsDrop(why); };
function wsStop() { clearTimeout(W.timer); W.timer = null; wsForget(); }
function wsCall(method, params, ms = 10000) {
  return new Promise((resolve, reject) => {
    if (!W.sock || !W.open) return reject(new Error('socket not open'));
    const id = ++W.rid;
    RS.note(WSS, 'trade-feed ws', method, 1, params);
    const t = setTimeout(() => { W.calls.delete(id); reject(new Error(method + ' timed out')); }, ms);
    W.calls.set(id, { resolve, reject, t });
    try { W.sock.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); } catch (e) { clearTimeout(t); W.calls.delete(id); reject(e); }
  });
}
let wsBuf = [], wsFlushing = false;
function wsMsg(data) {
  let j;
  try { j = JSON.parse(String(data)); } catch (e) { return; }
  W.msgs++; W.lastMsgAt = Date.now();
  if (j.method === 'eth_subscription' && j.params && j.params.result) {
    RS.note(WSS, 'trade-feed ws', 'eth_subscription (pushed log)');
    wsBuf.push(j.params.result);
    if (!wsFlushing) { wsFlushing = true; setImmediate(wsFlush); }
    return;
  }
  const c = j.id != null && W.calls.get(j.id);
  if (!c) return;
  W.calls.delete(j.id); clearTimeout(c.t);
  if (j.error) c.reject(new Error(j.error.message || 'rpc error')); else c.resolve(j.result);
}
async function wsFlush() { // in arrival order, one batch at a time
  while (wsBuf.length) {
    const b = wsBuf; wsBuf = [];
    try { await ingest(b); } catch (e) { console.log('[swaps] websocket log not read:', e.message || e); }
  }
  wsFlushing = false;
}
function wsPing() {
  // a socket that delivered something in the last 20s is alive: only a quiet one is asked (saves a request every 15s)
  if (W.lastMsgAt && Date.now() - W.lastMsgAt < 20000) return;
  wsCall('eth_blockNumber', []).then((h) => { const n = parseInt(h, 16); if (n > head) head = n; })
    .catch((e) => { if (W.open) wsRestart('keepalive: ' + (e.message || e)); });
}
// subscribe to exactly the pools that are ready; resubscribe when that set changes
async function wsSync() {
  if (!WSS) return;
  if (!pools.size) return wsStop();
  if (!W.sock) return wsStart();
  if (!W.open || W.subbing) return;
  const ready = readyIds();
  const addrs = ready.filter((a) => !isV4(a)).sort(), ids = ready.filter(isV4).sort();
  const key = addrs.join(',') + '|' + ids.join(',');
  if (key === W.key) return;
  W.subbing = true;
  const s = W.sock;
  try {
    const fresh = [];
    if (addrs.length) fresh.push(await wsCall('eth_subscribe', ['logs', { address: addrs, topics: [TOPICS23] }]));
    if (ids.length) fresh.push(await wsCall('eth_subscribe', ['logs', { address: POOL_MANAGER, topics: [T_SWAP4, ids] }]));
    if (W.sock !== s) return;
    const old = W.subs, first = W.key === null;
    Object.assign(W, { subs: fresh, key, retry: 1000, lastErr: '' });
    for (const id of old) wsCall('eth_unsubscribe', [id]).catch(() => {});
    if (first) console.log(`[swaps] websocket live on ${new URL(WSS).host}: ${ready.length} pool(s), safety poll every ${SAFETY_MS / 1000}s`);
    W.backfill = true; // catch whatever landed before the subscription started
    poll('backfill');
  } catch (e) {
    if (W.sock === s) wsRestart('subscribe: ' + (e.message || e));
  } finally {
    if (W.sock === s) W.subbing = false;
  }
}

// every 2s: drop pools nobody has asked about for a minute, read new pools, keep the socket subscribed, and poll
// (every time without the socket; with it, only the backfill and the slow safety net)
function startSetup(a, P) {
  P.setting = true;
  setup(a, P).then(() => { console.log(`[swaps] watching ${P.sym} ${P.kind} pool ${a}`); wsSync(); })
    .catch((e) => { P.err = String(e.message || e); console.log(`[swaps] cannot read pool ${a}: ${P.err}`); })
    .finally(() => { P.setting = false; });
}
function loop() {
  const now = Date.now();
  for (const [a, P] of pools) if (now - P.seen > 60000) pools.delete(a);
  if (!pools.size) { clearInterval(timer); timer = null; from = 0; wsStop(); return; }
  for (const [a, P] of pools) if (!P.ready && !P.setting) startSetup(a, P);
  wsSync();
  if (wsLive() && !W.backfill && now - polledAt < SAFETY_MS) return;
  poll(wsLive() && !W.backfill ? 'safety' : 'poll');
}

// Long polling: a browser that passes ?wait=N gets its reply the moment a new trade lands in one of its pools
// (or after N seconds with none), instead of polling every second.
const waiters = new Set();
const newest = (a) => { const P = pools.get(a); return P && P.events.length ? P.events[P.events.length - 1].s : 0; };
function notify() {
  for (const w of waiters) if (w.pools.some((a) => newest(a) > w.after)) { waiters.delete(w); clearTimeout(w.t); w.done(); }
}
function wait(spec, after, ms) {
  const list = spec.map((x) => x.split('~')[0]), aft = /^\d+$/.test(after || '') ? +after : null;
  if (aft === null || aft > seq || aft < SEQ0 || waiters.size >= 1000 || list.some((a) => newest(a) > aft)) return Promise.resolve();
  return new Promise((done) => {
    const w = { pools: list, after: aft, done };
    w.t = setTimeout(() => { waiters.delete(w); done(); }, Math.max(0, Math.min(ms, 15000)));
    waiters.add(w);
  });
}

// who: 'viewer' (a browser watching the fight) or 'recorder' (keeper/records.js, which follows every fight with
// USDC staked whether or not anyone is watching). Either keeps the pool on the shared feed; everyone reads the same one.
function swaps(spec, after, who = 'viewer', since = null) {
  const now = Date.now(), list = [];
  for (const x of spec) {
    const [a, stock] = x.split('~');
    list.push(a);
    if (!pools.has(a)) pools.set(a, { seen: now, ready: false, events: [], times: [], keys: new Set(), keyQ: [], stock: stock || null, by: {} });
    const P = pools.get(a);
    P.seen = now; P.by[who] = now;
    if (!P.ready && !P.setting && timer) startSetup(a, P);
  }
  if (!timer) { timer = setInterval(loop, 2000); loop(); }
  let aft = /^\d+$/.test(after || '') ? +after : null; // old block:log cursors restart from now
  if (aft !== null && (aft > seq || aft < SEQ0)) aft = SEQ0; // a cursor from before a server restart: everything since the restart is new
  // ts: the block time the pools' current prices are as of (now with the socket live, else the last block polled)
  const out = { head, ts: wsLive() ? chainNow() - 0.5 : from ? Math.min(est(from - 1), chainNow()) : Math.floor(now / 1000), now: chainNow(), cursor: String(aft ?? seq), pools: {}, events: [], error: lastErr || undefined,
    live: wsLive() ? 'websocket' : 'polling', waits: true };
  for (const a of list) {
    const P = pools.get(a);
    out.pools[a] = P.ready ? { p: P.p, tk: P.tk, sym: P.sym, kind: P.kind, usdq: STABLES.includes(P.quote), rate: P.times.filter((t) => now - t < 60000).length } : { pending: true, error: P.err };
    if (aft !== null) for (const e of P.events) if (e.s > aft) out.events.push(e);
    // since=<unix s>: the trades kept since then (a viewer joining a round late seeds its start price from them)
    if (since !== null && aft === null) for (const e of P.events) if (Number.isFinite(e.ts) && e.ts >= since) (out.history ||= []).push(e);
  }
  if (out.history) out.history.sort((x, y) => x.s - y.s);
  out.events.sort((x, y) => x.s - y.s);
  if (out.events.length) out.cursor = String(out.events[out.events.length - 1].s);
  return out;
}

function status() {
  const now = Date.now(), ago = (t) => (t ? Math.round((now - t) / 1000) : null);
  return { ...health, rpc: health.rpc && new URL(health.rpc).host, okAgoS: ago(health.okAt), endpoints: RPCS.map((u) => ({ host: new URL(u).host, resting: (rest.get(u) || 0) > now })),
    websocket: WSS ? { host: new URL(WSS).host, live: wsLive(), upS: wsLive() ? ago(W.since) : null, connects: W.connects, drops: W.drops, missedTrades: W.missed,
      messages: W.msgs, lastMsgAgoS: ago(W.lastMsgAt), lastErr: W.lastErr || undefined, subscriptions: W.subs.length } : { off: 'set BASE_WSS, or an Alchemy / QuickNode BASE_RPC' },
    mode: wsLive() ? `websocket + safety poll every ${SAFETY_MS / 1000}s` : 'polling every 2s', lastPollAgoS: ago(polledAt), waiting: waiters.size,
    pools: [...pools].map(([id, P]) => ({ id, sym: P.sym, kind: P.kind, ready: !!P.ready, err: P.err, rate: P.times.filter((t) => now - t < 60000).length,
      viewerAgoS: ago(P.by && P.by.viewer), recorderAgoS: ago(P.by && P.by.recorder) })) };
}

module.exports = { swaps, wait, status, _test: { pools, ingest, W, wsLive, stop() { clearInterval(timer); timer = null; pools.clear(); wsStop(); } } };
