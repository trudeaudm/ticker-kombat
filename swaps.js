// Every swap in the pools a fight is watching, straight from Base logs, so the arena can throw one
// punch per real trade. These are the same pools KombatRounds reads its TWAPs from.
//
// GET /api/swaps?pools=0xA,0xB&after=<cursor>
//   -> { cursor, head, pools: { addr: { p, sym } }, events: [{ pool, k, p, usd, buy }] }
// p is the stock's price in the pool's quote token (relative moves are what matter), usd is the
// trade size when the quote is USDC, buy = the trade bought the stock.
const RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const T_SWAP3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'; // Swap(address,address,int256,int256,uint160,uint128,int24)
const T_SYNC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1'; // Sync(uint112,uint112)
const T_SWAP2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822'; // Swap(address,uint256,uint256,uint256,uint256,address)
const T_SYNC_AERO = '0xcf2aa50876cdfbb541206f89af0ee78d44a2abf8d328e37fa4917f982149848a'; // Aerodrome v2: Sync(uint256,uint256)
const T_SWAP_AERO = '0xb3e2773606abfd36b5bd91394b3a54d1398336c65005baf7bf7a05efeffaf75b'; // Aerodrome v2: Swap(address,address,uint256,uint256,uint256,uint256)

let rid = 0;
async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }), signal: AbortSignal.timeout(8000),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}
const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
const word = (hex, i) => hex.slice(2 + 64 * i, 2 + 64 * (i + 1));
const sInt = (w) => { const v = BigInt('0x' + w); return v >= 1n << 255n ? v - (1n << 256n) : v; };
const Q96 = 2 ** 96;

const pools = new Map(); // addr -> { seen, ready, v3, stock0, quote, p, sym, events: [] }
let head = 0, from = 0, busy = false, timer = null, lastErr = '';

async function setup(addr, P) {
  // which token is the stock (DexScreener's base token), and is this a v3-style or v2-style pool?
  const d = await (await fetch(`https://api.dexscreener.com/latest/dex/pairs/base/${addr}`, { signal: AbortSignal.timeout(6000) })).json();
  const pair = (d.pairs || [d.pair]).filter(Boolean)[0];
  if (!pair) throw new Error('unknown pool');
  const base = pair.baseToken.address.toLowerCase();
  const t0 = '0x' + word(await call(addr, '0x0dfe1681'), 0).slice(24); // token0()
  const t1 = '0x' + word(await call(addr, '0xd21220a7'), 0).slice(24); // token1()
  P.stock0 = t0 === base;
  P.quote = P.stock0 ? t1 : t0;
  P.sym = pair.baseToken.symbol;
  try { // slot0() exists on v3/CL pools
    const s = await call(addr, '0x3850c7bd');
    P.v3 = true;
    P.p = price3(BigInt('0x' + word(s, 0)), P);
  } catch (e) { // v2: getReserves()
    const s = await call(addr, '0x0902f1ac');
    P.v3 = false;
    P.p = price2(BigInt('0x' + word(s, 0)), BigInt('0x' + word(s, 1)), P);
  }
  P.ready = true;
}
// raw quote-per-stock ratio (token decimals are a constant factor, so relative moves are exact)
function price3(sqrtP, P) { const r = (Number(sqrtP) / Q96) ** 2; return P.stock0 ? r : 1 / r; }
function price2(r0, r1, P) { const a = Number(r0), b = Number(r1); return P.stock0 ? b / a : a / b; }

async function poll() {
  if (busy) return;
  busy = true;
  try {
    const now = Date.now();
    for (const [a, P] of pools) if (now - P.seen > 60000) pools.delete(a);
    if (!pools.size) { clearInterval(timer); timer = null; return; }
    for (const [a, P] of pools) if (!P.ready && !P.setting) {
      P.setting = true;
      setup(a, P).catch((e) => { P.err = String(e.message || e); }).finally(() => { P.setting = false; });
    }
    head = parseInt(await rpc('eth_blockNumber', []), 16);
    if (!from) from = head - 5;
    if (from > head) return;
    const to = Math.min(head, from + 500);
    const addrs = [...pools.keys()].filter((a) => pools.get(a).ready);
    if (addrs.length) {
      const logs = await rpc('eth_getLogs', [{ address: addrs, fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), topics: [[T_SWAP3, T_SYNC, T_SWAP2, T_SYNC_AERO, T_SWAP_AERO]] }]);
      const pend = new Map(); // v2: a Swap follows its Sync in the same tx
      for (const l of logs) {
        const a = l.address.toLowerCase(), P = pools.get(a);
        if (!P) continue;
        const k = parseInt(l.blockNumber, 16) + ':' + parseInt(l.logIndex, 16);
        if (l.topics[0] === T_SWAP3) {
          const a0 = sInt(word(l.data, 0)), a1 = sInt(word(l.data, 1));
          P.p = price3(BigInt('0x' + word(l.data, 2)), P);
          const stockIn = P.stock0 ? a0 > 0n : a1 > 0n; // pool received stock = someone sold it
          const q = P.stock0 ? a1 : a0;
          push(P, { pool: a, k, p: P.p, buy: !stockIn, usd: P.quote === USDC ? Math.abs(Number(q)) / 1e6 : null });
        } else if (l.topics[0] === T_SYNC || l.topics[0] === T_SYNC_AERO) {
          P.p = price2(BigInt('0x' + word(l.data, 0)), BigInt('0x' + word(l.data, 1)), P);
          pend.set(l.transactionHash + a, { pool: a, k, p: P.p });
        } else {
          const e = pend.get(l.transactionHash + a);
          if (!e) continue;
          const in0 = BigInt('0x' + word(l.data, 0)), in1 = BigInt('0x' + word(l.data, 1));
          const out0 = BigInt('0x' + word(l.data, 2)), out1 = BigInt('0x' + word(l.data, 3));
          const stockIn = P.stock0 ? in0 > 0n : in1 > 0n;
          const q = P.stock0 ? in1 + out1 : in0 + out0;
          push(P, { ...e, buy: !stockIn, usd: P.quote === USDC ? Number(q) / 1e6 : null });
        }
      }
    }
    from = to + 1;
    lastErr = '';
  } catch (e) {
    lastErr = String(e.message || e);
  } finally {
    busy = false;
  }
}
function push(P, e) { P.events.push(e); if (P.events.length > 400) P.events.splice(0, P.events.length - 400); }

const cmp = (x, y) => { const [a, b] = x.split(':').map(Number), [c, d] = y.split(':').map(Number); return a - c || b - d; };

function swaps(list, after) {
  const now = Date.now();
  for (const a of list) {
    if (!pools.has(a)) pools.set(a, { seen: now, ready: false, events: [] });
    pools.get(a).seen = now;
  }
  if (!timer) { timer = setInterval(poll, 1500); poll(); }
  const out = { head, cursor: after || '', pools: {}, events: [], error: lastErr || undefined };
  for (const a of list) {
    const P = pools.get(a);
    out.pools[a] = P.ready ? { p: P.p, sym: P.sym, v3: P.v3 } : { pending: true, error: P.err };
    for (const e of P.events) if (!after || cmp(e.k, after) > 0) out.events.push(e);
  }
  out.events.sort((x, y) => cmp(x.k, y.k));
  if (out.events.length) out.cursor = out.events[out.events.length - 1].k;
  else if (!after && head) out.cursor = head + ':0';
  return out;
}

module.exports = { swaps };
