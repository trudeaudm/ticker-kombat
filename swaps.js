// Every swap in the pools a fight is watching, straight from Base logs, so the arena can throw one
// punch per real trade. Handles Uniswap v3 / Aerodrome Slipstream pools (by address), Uniswap v2 /
// Aerodrome v2 pools (by address, Sync+Swap), and Uniswap v4 pools (by 32-byte pool id, logged by
// the v4 PoolManager).
//
// GET /api/swaps?pools=<addr|poolId>,…&after=<cursor>
//   -> { cursor, head, pools: { id: { p, sym, kind, rate } }, events: [{ pool, k, p, usd, buy }] }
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
async function rpc1(url, method, params) {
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
async function rpc(method, params) {
  let last;
  for (let n = 0; n < RPCS.length; n++) {
    const url = RPCS[n]; // always the preferred endpoint first (BASE_RPC when set); public ones are fallback only
    if ((rest.get(url) || 0) > Date.now()) continue;
    try { const r = await rpc1(url, method, params); health.rpc = url; return r; } catch (e) {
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
const LAG = 1, OVERLAP = 8;
let seq = 0;
let head = 0, from = 0, busy = false, timer = null, lastErr = '', errs = 0, lastLog = 0;
// Block timestamps: every swap carries the real timestamp of its block (read from the chain, never assumed from a
// block interval), so the arena can place each price change at the moment the pool's oracle saw it: the same clock
// the contract scores rounds on. `now` in each reply is the chain's clock, so the browser can line its clock up.
let tsRef = null, rate = null; // rate: measured seconds per block
const bTs = new Map();
const est = (n) => (tsRef ? tsRef.ts + (n - tsRef.n) * (rate || 2) : Math.floor(Date.now() / 1000));
const chainNow = () => (tsRef ? tsRef.ts + (Date.now() - tsRef.at) / 1000 : Date.now() / 1000);
async function blockTs(n, hint) {
  if (hint) { const t = parseInt(hint, 16); if (t > 0) return t; }
  if (bTs.has(n)) return bTs.get(n);
  try {
    const b = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), false]);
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

async function poll() {
  if (busy) return;
  busy = true;
  try {
    const now = Date.now();
    for (const [a, P] of pools) if (now - P.seen > 60000) pools.delete(a);
    if (!pools.size) { clearInterval(timer); timer = null; from = 0; return; }
    for (const [a, P] of pools) if (!P.ready && !P.setting) {
      P.setting = true;
      setup(a, P).then(() => console.log(`[swaps] watching ${P.sym} ${P.kind} pool ${a}`))
        .catch((e) => { P.err = String(e.message || e); console.log(`[swaps] cannot read pool ${a}: ${P.err}`); })
        .finally(() => { P.setting = false; });
    }
    head = parseInt(await rpc('eth_blockNumber', []), 16);
    if (!tsRef || Date.now() - tsRef.at > 30000) {
      try {
        const [b, o] = await Promise.all([rpc('eth_getBlockByNumber', ['0x' + head.toString(16), false]), rpc('eth_getBlockByNumber', ['0x' + (head - 600).toString(16), false])]);
        if (b && b.timestamp) {
          tsRef = { n: head, ts: parseInt(b.timestamp, 16), at: Date.now() };
          if (o && o.timestamp) rate = (tsRef.ts - parseInt(o.timestamp, 16)) / 600;
        }
      } catch (e) { /* keep the old reference */ }
    }
    if (!from) from = head - 3;
    const to = Math.min(head - LAG, from + 200), lo = Math.max(1, Math.min(from, to + 1) - OVERLAP);
    if (lo > to) return;
    const ready = [...pools.keys()].filter((a) => pools.get(a).ready);
    const addrs = ready.filter((a) => !isV4(a)), ids = ready.filter(isV4);
    const range = { fromBlock: '0x' + lo.toString(16), toBlock: '0x' + to.toString(16) };
    const [l23, l4] = await Promise.all([
      addrs.length ? getLogs({ ...range, address: addrs, topics: [[T_SWAP3, T_SWAP_PCS, T_SYNC, T_SWAP2, T_SYNC_AERO, T_SWAP_AERO]] }) : [],
      ids.length ? getLogs({ ...range, address: POOL_MANAGER, topics: [T_SWAP4, ids] }) : [],
    ]);
    const logs = [...l23, ...l4].sort((x, y) => parseInt(x.blockNumber, 16) - parseInt(y.blockNumber, 16) || parseInt(x.logIndex, 16) - parseInt(y.logIndex, 16));
    const tsOf = new Map(); // each block's real timestamp (from the log when the RPC includes it, else the block)
    for (const l of logs) { const n = parseInt(l.blockNumber, 16); if (!tsOf.has(n)) tsOf.set(n, await blockTs(n, l.blockTimestamp)); }
    const pend = new Map(); // v2: a Swap follows its Sync in the same tx
    for (const l of logs) {
      const a = l.topics[0] === T_SWAP4 ? l.topics[1].toLowerCase() : l.address.toLowerCase(), P = pools.get(a);
      if (!P) continue;
      const k = parseInt(l.blockNumber, 16) + ':' + parseInt(l.logIndex, 16), ts = tsOf.get(parseInt(l.blockNumber, 16));
      if (l.topics[0] === T_SWAP3 || l.topics[0] === T_SWAP_PCS || l.topics[0] === T_SWAP4) {
        const a0 = sInt(word(l.data, 0)), a1 = sInt(word(l.data, 1));
        P.p = price3(BigInt('0x' + word(l.data, 2)), P);
        if (l.topics[0] !== T_SWAP4) P.tk = stockTick(sInt(word(l.data, 4)), P);
        // v3 amounts are the pool's deltas (+ = pool received); v4 amounts are the swapper's (- = swapper paid)
        const stockAmt = P.stock0 ? a0 : a1, quoteAmt = P.stock0 ? a1 : a0;
        const stockIn = P.kind === 'v4' ? stockAmt < 0n : stockAmt > 0n; // stock went into the pool = someone sold it
        push(P, { pool: a, k, ts, tx: l.transactionHash, p: P.p, tk: P.tk, buy: !stockIn, usd: STABLES.includes(P.quote) ? Math.abs(Number(quoteAmt)) / 1e6 : null, usdq: STABLES.includes(P.quote) });
      } else if (l.topics[0] === T_SYNC || l.topics[0] === T_SYNC_AERO) {
        P.p = price2(BigInt('0x' + word(l.data, 0)), BigInt('0x' + word(l.data, 1)), P);
        pend.set(l.transactionHash + a, { pool: a, k, ts, tx: l.transactionHash, p: P.p });
      } else {
        const e = pend.get(l.transactionHash + a);
        if (!e) continue;
        const in0 = BigInt('0x' + word(l.data, 0)), in1 = BigInt('0x' + word(l.data, 1));
        const out0 = BigInt('0x' + word(l.data, 2)), out1 = BigInt('0x' + word(l.data, 3));
        const stockIn = P.stock0 ? in0 > 0n : in1 > 0n;
        const q = P.stock0 ? in1 + out1 : in0 + out0;
        push(P, { ...e, buy: !stockIn, usd: STABLES.includes(P.quote) ? Number(q) / 1e6 : null, usdq: STABLES.includes(P.quote) });
      }
    }
    from = Math.max(from, to + 1);
    lastErr = '';
    Object.assign(health, { okAt: Date.now(), head, logs: health.logs + logs.length });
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
  if (P.keys.has(e.k)) return; // already delivered from an earlier, overlapping poll
  P.keys.add(e.k); P.keyQ.push(e.k); if (P.keyQ.length > 4000) P.keys.delete(P.keyQ.shift());
  e.s = ++seq;
  P.events.push(e); if (P.events.length > 600) P.events.splice(0, P.events.length - 600);
  const t = Date.now(); P.times.push(t); while (P.times.length && t - P.times[0] > 60000) P.times.shift();
}


function swaps(spec, after) {
  const now = Date.now(), list = [];
  for (const x of spec) {
    const [a, stock] = x.split('~');
    list.push(a);
    if (!pools.has(a)) pools.set(a, { seen: now, ready: false, events: [], times: [], keys: new Set(), keyQ: [], stock: stock || null });
    pools.get(a).seen = now;
  }
  if (!timer) { timer = setInterval(poll, 2000); poll(); }
  const aft = /^\d+$/.test(after || '') ? +after : null; // old block:log cursors restart from now
  // ts: the block time the pools' current prices are as of (the last block read)
  const out = { head, ts: from ? Math.min(est(from - 1), chainNow()) : Math.floor(now / 1000), now: chainNow(), cursor: String(aft ?? seq), pools: {}, events: [], error: lastErr || undefined };
  for (const a of list) {
    const P = pools.get(a);
    out.pools[a] = P.ready ? { p: P.p, tk: P.tk, sym: P.sym, kind: P.kind, usdq: STABLES.includes(P.quote), rate: P.times.filter((t) => now - t < 60000).length } : { pending: true, error: P.err };
    if (aft !== null) for (const e of P.events) if (e.s > aft) out.events.push(e);
  }
  out.events.sort((x, y) => x.s - y.s);
  if (out.events.length) out.cursor = String(out.events[out.events.length - 1].s);
  return out;
}

function status() {
  const now = Date.now();
  return { ...health, rpc: health.rpc && new URL(health.rpc).host, okAgoS: health.okAt ? Math.round((now - health.okAt) / 1000) : null, endpoints: RPCS.map((u) => ({ host: new URL(u).host, resting: (rest.get(u) || 0) > now })),
    pools: [...pools].map(([id, P]) => ({ id, sym: P.sym, kind: P.kind, ready: !!P.ready, err: P.err, rate: P.times.filter((t) => now - t < 60000).length })) };
}

module.exports = { swaps, status };
