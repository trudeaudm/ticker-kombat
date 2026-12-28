// Ticker Kombat web server: serves web/ and a tiny same-origin price API.
// No dependencies (Node 18+). Every price is onchain on Base: live ticks from each stock's
// deepest DEX pool (DexScreener), history from that pool's 1-minute candles (GeckoTerminal).
// Responses are cached server-side so every player shares one upstream request.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, 'web');
const PORT = process.env.PORT || 10000;
// Pool tiers (USD liquidity of the deepest pool): main card, wildcard (thin, swingier), or not allowed.
const MAIN_LIQ = +process.env.MAIN_LIQ || 250000;
const WILD_LIQ = +process.env.WILD_LIQ || 25000;
// A stock also needs real dollar volume on its one scoring pool: MIN_VOL5M_USD per 5 minutes (default $1,000; 0 turns
// the floor off; the older name MIN_VOL5 still works). It is measured so one big trade can't qualify a thin pool: the
// lower of (a) the median of DexScreener's 5-minute volume sampled every minute over the last VOL_WINDOW_MIN minutes
// (default 15) and (b) the last hour's volume / 12. Below it a stock doesn't rotate onto a USDC card or fight in
// points fights, and an idle unstaked card with a stock below it retires (cards with stakes are never touched).
const MIN_VOL5 = (() => { const v = process.env.MIN_VOL5M_USD ?? process.env.MIN_VOL5; return v !== undefined && v !== '' && Number.isFinite(+v) ? Math.max(0, +v) : 1000; })();
const VOL_WINDOW_MIN = +process.env.VOL_WINDOW_MIN || 15;
const volSamples = new Map(); // scoring pool -> [{ at, m5 }]
function recentVol5(pair, m5, h1) {
  const now = Date.now(), L = (volSamples.get(pair) || []).filter((x) => now - x.at < VOL_WINDOW_MIN * 60000);
  if (!L.length || now - L[L.length - 1].at >= 50000) L.push({ at: now, m5 });
  volSamples.set(pair, L);
  const v = L.map((x) => x.m5).sort((a, b) => a - b), mid = v.length >> 1;
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return { vol5avg: Math.min(median, h1 / 12), volSamples: v.length };
}
// Activity on the stock's one pool, in trades over the last hour: below MIN_TX1H a stock doesn't fight (a round
// needs trades at both ends of its minute to move), and a main card needs MAIN_TX1H as well as MAIN_LIQ.
// MIN_TX1H / MIN_TX1H_LOW + MIN_TX5M and MAIN_TX1H / MAIN_TX1H_LOW + MAIN_TX5M: see activity.js
const ACT = require('./activity');
const ACTIVITY = ACT.activityConfig();
const MIN_TX1H = ACTIVITY.minTx1h, MAIN_TX1H = ACTIVITY.mainTx1h;
// David's picks. FIGHTERS limits the roster (points fights, the arena and USDC card rotation) to these stocks, each
// as TICKER:0xpool (the usual form: the pool names the token too), or a bare ticker / token address to let the
// server pick the stock's busiest pool: "META:0xpool,GOOGL:0xpool,...". /api/fighters prints a ready-made value. Unset = every Coinbase stock that qualifies. Stocks on
// a live card always stay. The activity minimums still apply. PAIRS (optional, "META/GOOGL,NVDA/SNDK") limits which
// pairs the keeper may rotate onto USDC cards. Both are read from Render's environment, so editing them only restarts
// the service: no contract change.
const FIGHTERS = (() => {
  const m = new Map();
  for (const x of String(process.env.FIGHTERS || '').split(',')) {
    const [t, pool] = x.trim().split(':').map((y) => (y || '').trim());
    const pin = /^0x[0-9a-fA-F]{40}$/.test(pool || '') ? pool.toLowerCase() : null;
    if (/^0x[0-9a-fA-F]{40}$/.test(t)) m.set(t.toLowerCase(), pin); // the stock's token address (exact)
    else if (/^[A-Za-z.]{1,8}$/.test(t)) m.set(t.toUpperCase(), pin); // or its ticker in Coinbase's list
  }
  return m.size ? m : null;
})();
const PAIRS = (() => {
  const L = String(process.env.PAIRS || '').split(',').map((x) => x.trim().toUpperCase().split('/')).filter((x) => x.length === 2 && x[0] && x[1]);
  return L.length ? new Set(L.map((x) => [...x].sort().join('/'))) : null;
})();
const UA = 'ticker-kombat/1.0';
const cache = new Map();

async function getJSON(url, ms = 8000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) { if (r.body) r.body.cancel().catch(() => {}); throw new Error(`${new URL(url).hostname} HTTP ${r.status}`); } // free its connection
  return r.json();
}
function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && hit.data !== undefined && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.data);
  if (hit && hit.pending) return hit.pending;
  const pending = fn().then(
    (data) => { cache.set(key, { at: Date.now(), data }); return data; },
    (e) => { if (hit && hit.data !== undefined) { cache.set(key, hit); return hit.data; } cache.delete(key); throw e; },
  );
  cache.set(key, { ...(hit || {}), pending });
  return pending;
}
// Some keys come from the address bar (a pool, a fight id), so entries nobody has refreshed for an hour are dropped.
setInterval(() => { const old = Date.now() - 3600000; for (const [k, v] of cache) if (!v.pending && v.at < old) cache.delete(k); }, 10 * 60000).unref();

// Stocks on the live fight cards, read from the contract itself: ticker -> token address (the non-USDC side of
// each card's pool). Keeps a card stock on the site even when Coinbase's list drops it (as happened to AAPL).
// A card's pools and tokens never change once it is added, so each card's two sides are read once and kept;
// only the live flags are refreshed (one call for all cards, shared with the keepers: keeper/cards.js).
let chainProv = null;
const baseProvider = () => {
  const { ethers } = require('ethers');
  return chainProv || (chainProv = require('./rpcstats').provider(process.env.BASE_RPC || 'https://mainnet.base.org', 'site'));
};
const cardSides = new Map(); // card index -> [side A, side B] without the live flag
function cardStocks() {
  return cached('cardStocks', 2 * 60 * 1000, async () => {
    if (!process.env.ROUNDS) return [];
    const { ethers } = require('ethers');
    const prov = baseProvider();
    const book = require('./keeper/cards').cardBook(process.env.ROUNDS, prov);
    const tok = (a) => new ethers.Contract(a, ['function token0() view returns (address)', 'function token1() view returns (address)'], prov);
    const out = [];
    for (const k of await book.all()) {
      if (!cardSides.has(k.i)) {
        const br = await book.bridges(k.i);
        const sides = [];
        for (const [pool, tick, bridge] of [[k.poolA, k.A, br[0]], [k.poolB, k.B, br[1]]]) {
          const [t0, t1] = (await Promise.all([tok(pool).token0(), tok(pool).token1()])).map((x) => x.toLowerCase());
          let quote = STABLES.includes(t0) ? t0 : t1;
          if (bridge) { // the stock is quoted in the bridge's non-USDC token (e.g. WETH)
            const [b0, b1] = (await Promise.all([tok(bridge).token0(), tok(bridge).token1()])).map((x) => x.toLowerCase());
            quote = b0 === USDC ? b1 : b0;
          }
          const stock = quote === t0 ? t1 : t0;
          sides.push({ symbol: tick, contract_address: stock, name: tick, pool, bridge: bridge || null, quote });
        }
        cardSides.set(k.i, sides);
      }
      for (const s of cardSides.get(k.i)) out.push({ ...s, live: k.live });
    }
    return out;
  });
}

// USD price of the stock in a DexScreener pair, whichever side of the pair it is on (priceUsd is the base token's;
// priceNative is the base priced in the quote, so the quote's dollar price is priceUsd / priceNative).
function stockUsd(p, stock) {
  const base = String((p.baseToken || {}).address || '').toLowerCase();
  if (!base || !stock || base === stock) return +p.priceUsd;
  return +p.priceNative > 0 ? +p.priceUsd / +p.priceNative : NaN;
}

// A stock may be scored on a pool that quotes it in another token, if that token has a deep USDC pool to turn
// prices into dollars (the "bridge"). The contract adds the two pools' ticks (log prices), so a stock that is flat in
// dollars stays flat even while ETH moves. Only these quote tokens are used (BRIDGE_TOKENS overrides): WETH, cbBTC.
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BRIDGE_TOKENS = (process.env.BRIDGE_TOKENS || '0x4200000000000000000000000000000000000006,0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf')
  .toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
const BRIDGE_LIQ = +process.env.BRIDGE_LIQ || 1e6; // a bridge pool needs at least this much liquidity
const isCL = (p) => String(p.pairAddress || '').length === 42 && !(p.labels || []).some((l) => /^v[24]$/i.test(l)); // has observe
// The bridge for a quote token: its busiest token/USDC concentrated-liquidity pool.
function bridgePool(token) {
  return cached('bridge' + token, 10 * 60 * 1000, async () => {
    const j = await getJSON('https://api.dexscreener.com/token-pairs/v1/base/' + token);
    const L = (Array.isArray(j) ? j : j.pairs || []).filter((p) => {
      const b = String((p.baseToken || {}).address || '').toLowerCase(), q = String((p.quoteToken || {}).address || '').toLowerCase();
      return ((b === token && q === USDC) || (q === token && b === USDC)) && isCL(p) && ((p.liquidity || {}).usd || 0) >= BRIDGE_LIQ;
    }).sort((x, y) => (+((y.volume || {}).h1) || 0) - (+((x.volume || {}).h1) || 0));
    const p = L[0];
    if (!p) return null;
    const b = String(p.baseToken.address).toLowerCase();
    return { pair: String(p.pairAddress).toLowerCase(), sym: b === token ? p.baseToken.symbol : p.quoteToken.symbol, usd: b === token ? +p.priceUsd : stockUsd(p, token) };
  });
}

// Coinbase's tokenized stock list. On Dec 6 2026 it came back with only its first 100 tokens (sorted by address)
// while Coinbase had about 138, which hid AMZN, MSFT, MU, PLTR, HOOD, TTWO and more (and META, NVDA, AAPL, SPCX were
// only on the site because they sit on live cards). So: follow a next-page token or URL if the response carries one,
// then add KNOWN_STOCKS (found on DexScreener past that cut) and STOCKS_EXTRA from the environment
// ("TICKER:0xtoken,..."), skipping any address already listed. The list changes rarely: kept 10 minutes.
const CB_LIST = 'https://api.coinbase.com/v1/tokenized-stocks';
const KNOWN_STOCKS = {
  NVDA: '0xb20000000000000000000078ee7ce2fe4908108c', META: '0xb2000000000000000000008bc8786b856e61707c',
  AAPL: '0xb200000000000000000000c2e324d24d7eecd1fb', SPCX: '0xb2000000000000000000007b9fcbd005511acbd5',
  AMZN: '0xb200000000000000000000d9192b6b456483c2e8', MSFT: '0xb200000000000000000000ab99cfa739e253872b',
  MU: '0xb200000000000000000000fd2f87532b90095211', PLTR: '0xb2000000000000000000007d16372840df4dabbe',
  HOOD: '0xb2000000000000000000006f944897540579d3f2', TTWO: '0xb200000000000000000000f720c26062bc3067da',
  AVGO: '0xb200000000000000000000fc737aea6196ab5a4c', LLY: '0xb200000000000000000000f1a0f91e34892e4718',
  MRVL: '0xb200000000000000000000ec3c4c7395cc609813', MRNA: '0xb200000000000000000000e215e9b76ecba02468',
  CRWV: '0xb200000000000000000000f111184a74720787e6', SONY: '0xb200000000000000000000a26326a922ffa87f6c',
  GME: '0xb2000000000000000000007790ed6e48e06ed935',
};
function nextPage(j, url) {
  const p = (j && (j.pagination || j.page_info || j.meta)) || {};
  const pick = (o, ks) => { for (const k of ks) if (o && typeof o[k] === 'string' && o[k]) return [k, o[k]]; return null; };
  const hit = pick(j, ['next_page_token', 'nextPageToken', 'next_cursor', 'nextCursor', 'next_uri', 'next', 'cursor'])
    || pick(p, ['next_page_token', 'nextPageToken', 'next_cursor', 'nextCursor', 'next_uri', 'next', 'cursor']);
  if (!hit) return null;
  const [k, v] = hit;
  if (/^https?:\/\//.test(v)) return v;
  if (v.startsWith('/')) return new URL(v, url).href;
  const param = /page_?token/i.test(k) ? (/_/.test(k) ? 'page_token' : 'pageToken') : 'cursor';
  const u = new URL(CB_LIST); u.searchParams.set(param, v); return u.href;
}
function coinbaseStocks() {
  return cached('cbStocks', 10 * 60 * 1000, async () => {
    const toks = [], seen = new Set(), pages = new Set();
    let url = CB_LIST;
    for (let n = 0; url && n < 20 && !pages.has(url); n++) {
      pages.add(url);
      const j = await getJSON(url);
      const L = (Array.isArray(j) ? j : Object.values(j || {}).find(Array.isArray) || []).filter((t) => t && t.contract_address && t.symbol);
      let added = 0;
      for (const t of L) { const a = t.contract_address.toLowerCase(); if (!seen.has(a)) { seen.add(a); toks.push(t); added++; } }
      url = added ? nextPage(j, url) : null;
    }
    const fromList = toks.length;
    const extra = { ...KNOWN_STOCKS };
    for (const x of String(process.env.STOCKS_EXTRA || '').split(',')) {
      const [t, a] = x.trim().split(':').map((y) => (y || '').trim());
      if (/^[A-Za-z.]{1,8}$/.test(t || '') && /^0x[0-9a-fA-F]{40}$/.test(a || '')) extra[t.toUpperCase()] = a.toLowerCase();
    }
    const syms = new Set(toks.map((t) => t.symbol.replace(/c$/, '')));
    for (const [t, a] of Object.entries(extra)) if (!seen.has(a) && !syms.has(t)) { seen.add(a); toks.push({ symbol: t + 'c', name: t, contract_address: a }); }
    console.log(`[roster] ${fromList} stocks from Coinbase in ${pages.size} page(s), ${toks.length - fromList} added from KNOWN_STOCKS/STOCKS_EXTRA`);
    return toks;
  });
}

// Every pool DexScreener lists for one stock. token-pairs/v1 returns them all; the batch tokens/v1 call used before
// returned ONE pair per token, often a small Uniswap v4 pool, which hid the deep Slipstream USDC pools of AMD, ANT,
// TSLA, MSTR, NFLX and others. Pool lists change slowly, so each is kept POOL_LIST_MIN minutes (default 5); the
// pools that could be scored then get fresh numbers on every roster pass, 30 at a time (freshPairs).
//
// DexScreener allows about 300 requests a minute, and Coinbase now lists 300+ stocks, so asking for every list at once
// (a restart did) got most of them refused with HTTP 429. So at most POOL_LISTS_PER_MIN lists are asked for a minute, the
// stocks that matter first (roster() orders them), a refusal pauses them for 30s, and a stock with no pool at all is
// looked at again only every NO_POOL_MS. A list not refreshed yet keeps its last answer; a stock never read yet waits
// for the next pass a minute later.
const POOL_LIST_MS = (+process.env.POOL_LIST_MIN || 5) * 60000;
const NO_POOL_MS = Math.max(POOL_LIST_MS, 30 * 60000);
const POOL_LISTS_PER_MIN = +process.env.POOL_LISTS_PER_MIN || 180;
let listSent = [], listCoolUntil = 0; // when each list was asked for (last minute)
let listMiss = { waiting: 0, failed: 0, err: '' }; // stocks without a list in this roster pass, for one log line
function tokenPairs(addr) {
  const hit = cache.get('tp' + addr);
  return cached('tp' + addr, hit && hit.data && !hit.data.length ? NO_POOL_MS : POOL_LIST_MS, async () => {
    const now = Date.now();
    listSent = listSent.filter((t) => now - t < 60000);
    if (now < listCoolUntil || listSent.length >= POOL_LISTS_PER_MIN) throw Object.assign(new Error('waiting its turn'), { waiting: true });
    listSent.push(now);
    try {
      const j = await getJSON('https://api.dexscreener.com/token-pairs/v1/base/' + addr);
      return Array.isArray(j) ? j : (j && j.pairs) || [];
    } catch (e) {
      if (/HTTP 429/.test(e.message)) listCoolUntil = Date.now() + 30000;
      throw e;
    }
  }).catch((e) => { if (e.waiting) listMiss.waiting++; else { listMiss.failed++; listMiss.err = e.message; } return []; });
}
async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
async function freshPairs(pairs) {
  const ids = [...new Set(pairs.map((p) => String(p.pairAddress || '').toLowerCase()))];
  const fresh = new Map();
  for (let i = 0; i < ids.length; i += 30) {
    try {
      const j = await getJSON('https://api.dexscreener.com/latest/dex/pairs/base/' + ids.slice(i, i + 30).join(','));
      for (const p of (Array.isArray(j) ? j : (j && j.pairs) || [])) fresh.set(String(p.pairAddress || '').toLowerCase(), p);
    } catch (e) { console.log('[roster] pool refresh failed, using pool-list numbers:', e.message); }
  }
  return pairs.map((p) => { const f = fresh.get(String(p.pairAddress || '').toLowerCase()); return f ? { ...p, ...f, labels: f.labels || p.labels } : p; });
}

// Coinbase tokenized stocks on Base, each with ONE pool: the same pool the USDC fights score it on. For a stock on
// a live fight card that is the card's pool (read from the contract); otherwise the stock's busiest
// concentrated-liquidity pool (Uniswap v3 / Slipstream) by dollar volume in the last hour, quoted in USDC or in a
// bridge token (WETH, cbBTC) whose USDC pool turns it into dollars. Points fights, the arena and the tiers all use it.
// (It used to take the deepest pool of any kind and judge activity by its last-5-minute volume, so a stock
// whose deep pool sat idle was dropped even while its scored USDC pool was trading.)
// Card stocks missing from Coinbase's list are added from the contract (cardStocks).
function roster() {
  return cached('roster', 60 * 1000, async () => {
    const toks = await coinbaseStocks();
    try {
      const have = new Set(toks.map((t) => t.symbol.replace(/c$/, '')));
      for (const t of await cardStocks()) if (t.symbol && !have.has(t.symbol)) { toks.push(t); have.add(t.symbol); }
    } catch (e) { console.log('[roster] card stocks unavailable:', e.shortMessage || e.message); }
    const cardPool = {}, cardBridge = {};
    try { for (const t of await cardStocks()) if (t.pool && (t.live || !cardPool[t.symbol])) { cardPool[t.symbol] = t.pool; cardBridge[t.symbol] = t.bridge || null; } } catch (e) { /* no cards */ }
    const bridges = {};
    for (const b of BRIDGE_TOKENS) { try { bridges[b] = await bridgePool(b); } catch (e) { bridges[b] = null; } }
    const out = [];
    // stocks on cards, David's picks, the known busy ones and any with pools go first: they get their lists if DexScreener runs short
    const known = new Set(Object.values(KNOWN_STOCKS));
    const rank = (t) => {
      const a = t.contract_address.toLowerCase(), sym = t.symbol.replace(/c$/, ''), hit = cache.get('tp' + a);
      return cardPool[sym] ? 0 : (FIGHTERS && (FIGHTERS.has(a) || FIGHTERS.has(sym))) || known.has(a) ? 1 : hit && hit.data ? (hit.data.length ? 2 : 4) : 3;
    };
    const order = toks.map((t) => [rank(t), t]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
    listMiss = { waiting: 0, failed: 0, err: '' };
    for (let i = 0; i < order.length; i += 30) {
      const chunk = order.slice(i, i + 30);
      // every pool of every stock in the chunk (one list per stock), then fresh numbers for the ones that could be scored
      const lists = await mapLimit(chunk, 6, (t) => tokenPairs(t.contract_address.toLowerCase()));
      const scoreQuote = (p) => [(p.baseToken || {}).address, (p.quoteToken || {}).address].some((x) => { x = String(x || '').toLowerCase(); return x === USDC || !!(bridges[x] && bridges[x].pair); });
      const pairs = await freshPairs(lists.flat().filter((p) => isCL(p) && scoreQuote(p)));
      for (const t of chunk) {
        const a = t.contract_address.toLowerCase(), sym = t.symbol.replace(/c$/, '');
        const tx = (p, k) => ((p.txns || {})[k] || {}).buys + ((p.txns || {})[k] || {}).sells || 0;
        const quoteOf = (p) => {
          const b = String((p.baseToken || {}).address || '').toLowerCase(), q = String((p.quoteToken || {}).address || '').toLowerCase();
          return b === a ? q : q === a ? b : null;
        };
        // scoreable pools: the stock against USDC, or against a bridge token that has a deep USDC pool
        const cands = (pairs || []).filter((p) => { const q = quoteOf(p); return q && isCL(p) && (q === USDC || (bridges[q] && bridges[q].pair)); });
        const key = FIGHTERS && (FIGHTERS.has(a) ? a : FIGHTERS.has(sym) ? sym : null);
        const pin = key ? FIGHTERS.get(key) : null; // a pool David chose for this stock
        const picked = !FIGHTERS || !!key || !!cardPool[sym];
        const want = cardPool[sym] || pin;
        const found = want && cands.find((p) => String(p.pairAddress).toLowerCase() === want);
        if (pin && !found && !cardPool[sym]) console.log(`[roster] ${sym}: picked pool ${pin} is not a v3/Slipstream pool quoted in USDC, WETH or cbBTC; ${sym} sits out`);
        const best = found || (pin && !cardPool[sym] ? null : // a picked pool that can't be scored: no silent swap to another pool
          cands.sort((x, y) => (+((y.volume || {}).h1) || 0) - (+((x.volume || {}).h1) || 0) || tx(y, 'h1') - tx(x, 'h1') || ((y.liquidity || {}).usd || 0) - ((x.liquidity || {}).usd || 0))[0]); // most dollar volume in the last hour
        const quote = best ? quoteOf(best) : null;
        const onCard = !!cardPool[sym] && !!best && String(best.pairAddress).toLowerCase() === cardPool[sym];
        const bridge = !best ? null : onCard ? cardBridge[sym] : quote === USDC ? null : bridges[quote].pair;
        const liq = best ? (best.liquidity || {}).usd || 0 : 0;
        const vol5 = best ? +((best.volume || {}).m5 || 0) : 0, vol1h = best ? +((best.volume || {}).h1 || 0) : 0;
        const { vol5avg, volSamples: nVol } = best ? recentVol5(String(best.pairAddress).toLowerCase(), vol5, vol1h) : { vol5avg: 0, volSamples: 0 };
        const volOk = vol5avg >= MIN_VOL5;
        const tx5 = best ? tx(best, 'm5') : 0, tx1h = best ? tx(best, 'h1') : 0;
        out.push({
          t: t.symbol.replace(/c$/, ''), name: t.name, addr: t.contract_address,
          logo: t.logo_url || t.image_url || t.icon_url || t.logo || t.image || (best && best.info && best.info.imageUrl) || null,
          pair: best ? String(best.pairAddress).toLowerCase() : null, dex: best ? best.dexId : null, liq: Math.round(liq), vol5: Math.round(vol5), vol1h: Math.round(vol1h), vol5avg: Math.round(vol5avg), volSamples: nVol, volOk, tx5, tx1h, onCard,
          quote, quoteSym: best ? (quoteOf(best) === String(best.baseToken.address).toLowerCase() ? best.baseToken.symbol : (best.quoteToken || {}).symbol) : null,
          bridge, // the quote token's USDC pool when the stock's pool isn't stock/USDC (dollars = price in quote x quote's dollar price)
          p: best ? stockUsd(best, a) : t.nav_price ? +t.nav_price : null,
          // a card stock stays fightable on its card pool while its card is up (the keeper retires it when idle and thin);
          // others need the trade floors in activity.js and MIN_VOL5M_USD of steady 5-minute volume
          picked, // in David's FIGHTERS list (always true when the list is unset)
          tier: !best || !picked ? 'none' : onCard ? (liq >= MAIN_LIQ ? 'main' : 'wild') : !ACT.fightable(ACTIVITY, tx1h, tx5) || !volOk ? 'none' : liq >= MAIN_LIQ && ACT.mainBusy(ACTIVITY, tx1h, tx5) ? 'main' : liq >= WILD_LIQ ? 'wild' : 'none',
        });
      }
    }
    if (listMiss.waiting || listMiss.failed) console.log(`[roster] ${listMiss.waiting + listMiss.failed} of ${order.length} stocks have no pool list yet, trying again next pass${listMiss.failed ? ` (${listMiss.failed} refused: ${listMiss.err})` : ''}`);
    const at = new Map(toks.map((t, i) => [t.contract_address, i])); // back in Coinbase's order
    return out.sort((x, y) => at.get(x.addr) - at.get(y.addr));
  });
}

function pool(sym) {
  return cached('pool' + sym, 2000, async () => {
    const r = (await roster()).find((x) => x.t === sym);
    if (!r || !r.pair || r.tier === 'none') throw new Error('no eligible pool');
    const j = await getJSON(`https://api.dexscreener.com/latest/dex/pairs/base/${r.pair}`, 5000);
    const p = (j.pairs || [j.pair])[0];
    return { sym, p: stockUsd(p, String(r.addr || '').toLowerCase()), liq: Math.round((p.liquidity || {}).usd || 0), dex: p.dexId, tier: r.tier, t: Math.floor(Date.now() / 1000) };
  });
}

// 1-minute candles of the stock's deepest Base pool (GeckoTerminal, keyless).
// Minutes without a trade are forward-filled so the series has no holes.
// GeckoTerminal's free API allows ~30 requests a minute per IP. Queue calls ~2.2s apart, and after
// a 429 back off (1 min, doubling to 10) while cached history keeps being served.
let geckoQ = Promise.resolve(), geckoCoolUntil = 0, geckoCool = 60 * 1000;
function gecko(url) {
  const run = geckoQ.then(async () => {
    if (Date.now() < geckoCoolUntil) throw new Error('geckoterminal cooling down');
    try {
      const j = await getJSON(url, 8000);
      geckoCool = 60 * 1000;
      return j;
    } catch (e) {
      if (/HTTP 429/.test(e.message)) { geckoCoolUntil = Date.now() + geckoCool; geckoCool = Math.min(geckoCool * 2, 10 * 60 * 1000); }
      throw e;
    }
  });
  geckoQ = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 2200)));
  return run;
}

function poolHistory(sym) {
  return cached('ph' + sym, 10 * 60 * 1000, async () => {
    const r = (await roster()).find((x) => x.t === sym);
    if (!r || !r.pair || r.tier === 'none') throw new Error('no eligible pool');
    const j = await gecko(`https://api.geckoterminal.com/api/v2/networks/base/pools/${r.pair}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&token=${r.addr}`);
    const rows = (((j.data || {}).attributes || {}).ohlcv_list || []).map((x) => [+x[0], +x[4]]).filter((x) => x[1] > 0).sort((a, b) => a[0] - b[0]);
    if (!rows.length) throw new Error('no pool candles');
    const t = [], c = [];
    const end = Math.floor(Date.now() / 60000) * 60;
    let k = 0, last = rows[0][1];
    for (let m = Math.floor(rows[0][0] / 60) * 60; m <= end; m += 60) {
      while (k < rows.length && rows[k][0] <= m) last = rows[k++][1];
      t.push(m); c.push(+last.toFixed(4));
    }
    return { sym, t: t.slice(-1000), c: c.slice(-1000), dex: r.dex, tier: r.tier };
  });
}

// The pool's most recent real trades (GeckoTerminal, up to ~300), oldest first: {t, p, buy, usd}.
// Points fights on quiet pools replay this tape so every punch is still a real trade.
function tape(sym) {
  return cached('tape' + sym, 60 * 1000, async () => {
    const r = (await roster()).find((x) => x.t === sym);
    if (!r || !r.pair || r.tier === 'none') throw new Error('no eligible pool');
    const stock = String(r.addr).toLowerCase();
    const j = await gecko(`https://api.geckoterminal.com/api/v2/networks/base/pools/${r.pair}/trades`);
    const out = [];
    for (const d of j.data || []) {
      const a = d.attributes || {};
      const toStock = String(a.to_token_address || '').toLowerCase() === stock;
      const fromStock = String(a.from_token_address || '').toLowerCase() === stock;
      const buy = toStock || (!fromStock && a.kind === 'buy');
      const p = +(toStock ? a.price_to_in_usd : fromStock ? a.price_from_in_usd : buy ? a.price_to_in_usd : a.price_from_in_usd);
      const t = Math.floor(Date.parse(a.block_timestamp) / 1000);
      if (p > 0 && t > 0) out.push({ t, p, buy, usd: Math.round(+a.volume_in_usd || 0) });
    }
    out.sort((x, y) => x.t - y.t);
    return { sym, pair: r.pair, trades: out };
  });
}

// Every active Base pool that trades this stock (any DEX, fee tier or v4 hook), busiest first. A stock's
// trades are spread across many pools, so the arena watches all of them, not just the deepest.
const STABLES = ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca']; // USDC, USDbC
function stockPools(sym) {
  return cached('sp' + sym, 60 * 1000, async () => {
    const r = (await roster()).find((x) => x.t === sym);
    if (!r || !r.addr) throw new Error('unknown stock');
    const stock = String(r.addr).toLowerCase();
    const pairs = await getJSON('https://api.dexscreener.com/token-pairs/v1/base/' + stock);
    const all = (Array.isArray(pairs) ? pairs : pairs.pairs || [])
      .map((p) => {
        const base = String((p.baseToken || {}).address || '').toLowerCase(), quote = String((p.quoteToken || {}).address || '').toLowerCase();
        if (base !== stock && quote !== stock) return null;
        const other = base === stock ? quote : base;
        const m5 = (p.txns || {}).m5 || {}, h1 = (p.txns || {}).h1 || {};
        return { id: String(p.pairAddress || '').toLowerCase(), dex: p.dexId, labels: p.labels || [], liq: Math.round((p.liquidity || {}).usd || 0),
          tx5: (m5.buys || 0) + (m5.sells || 0), tx1h: (h1.buys || 0) + (h1.sells || 0), quote: other, quoteSym: base === stock ? (p.quoteToken || {}).symbol : (p.baseToken || {}).symbol, usdq: STABLES.includes(other) };
      })
      .filter((p) => p && /^0x([0-9a-f]{40}|[0-9a-f]{64})$/.test(p.id) && (p.tx1h > 0 || p.liq >= 5000))
      .sort((a, b) => b.tx5 - a.tx5 || b.tx1h - a.tx1h || b.liq - a.liq);
    const pools = all.slice(0, 8);
    // The pool a fight card should score this stock on: KombatRounds reads past prices with `observe`, so it
    // must be a stock/USDC concentrated-liquidity pool (Uniswap v3 / Aerodrome Slipstream; not v4, not v2),
    // and it must actually trade, or every round scores 0 to 0 and the fight is refunded.
    const scoreable = all
      .filter((p) => p.usdq && p.id.length === 42 && !p.labels.some((l) => /^v[24]$/i.test(l)))
      .sort((a, b) => b.tx1h - a.tx1h || b.liq - a.liq)[0] || null;
    return { sym, stock, pools, tx5: pools.reduce((s, p) => s + p.tx5, 0), scoreable };
  });
}

const nudgedAt = new Map(); // fight id -> last /api/nudge (ms)
function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function api(url, res) {
  const sym = (url.searchParams.get('sym') || '').toUpperCase();
  try {
    if (url.pathname === '/api/leaderboard') return json(res, 200, require('./leaderboard').board());
    if (url.pathname === '/api/fightbets') {
      // Every wager on one KombatRounds fight, from its Backed events (the house wallet's seed is marked).
      const id = url.searchParams.get('id') || '';
      if (!/^\d{1,40}$/.test(id) || !process.env.ROUNDS) return json(res, 400, { error: 'id=<fight id>' });
      return json(res, 200, await cached('fb' + id, 8000, async () => {
        const { ethers } = require('ethers');
        const prov = baseProvider();
        // the chain head from the keeper's shared reads when it runs here (no extra request), else asked once a minute
        const B = require('./keeper/board').existing(process.env.ROUNDS);
        const snap = B && B.peek();
        const head = snap && Date.now() - snap.at < 120000 ? snap.block + Math.floor((Date.now() - snap.at) / 200) // 200ms blocks since that read
          : await cached('headBlock', 60000, () => prov.getBlockNumber());
        const topic = '0x08361e36193139e0306347cfe6ee9e4701ec41a620b17deac31b488519aa0fcd'; // Backed(uint256,address,uint8,uint256,uint256)
        const logs = await prov.getLogs({ address: process.env.ROUNDS, topics: [topic, ethers.toBeHex(BigInt(id), 32)], fromBlock: Math.max(0, head - 9300), toBlock: 'latest' });
        let house = null;
        try { if (process.env.HOUSE_PRIVATE_KEY) house = new ethers.Wallet(process.env.HOUSE_PRIVATE_KEY).address.toLowerCase(); } catch (e) { /* no house */ }
        const bets = logs.map((l) => {
          const w = l.data.slice(2).match(/.{64}/g) || [];
          const who = '0x' + l.topics[2].slice(26).toLowerCase();
          return { who, side: Number(BigInt('0x' + w[0])), usd: Number(BigInt('0x' + w[1])) / 1e6, tx: l.transactionHash, house: who === house };
        });
        const pot = (k) => +bets.filter((x) => x.side === k).reduce((t, x) => t + x.usd, 0).toFixed(2);
        return { id, bets, potA: pot(0), potB: pot(1) };
      }));
    }
    if (url.pathname === '/api/mybets') {
      const a = (url.searchParams.get('addr') || '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(a)) return json(res, 400, { error: 'addr=0x…' });
      return json(res, 200, require('./leaderboard').betsOf(a));
    }
    if (url.pathname === '/api/wagers') {
      const a = (url.searchParams.get('addr') || '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(a)) return json(res, 400, { error: 'addr=0x…' });
      return json(res, 200, await require('./wagers').wagers(a, { fresh: url.searchParams.has('fresh') }));
    }
    if (url.pathname === '/api/contracts') return json(res, 200, require('./contracts').contracts());
    if (url.pathname === '/api/cards') {
      // The live USDC cards, from the card book the keepers already keep (keeper/cards.js): one cached read for every
      // visitor instead of each browser reading every card ever created from a public RPC before it shows anything.
      if (!process.env.ROUNDS) return json(res, 200, { rounds: null, cards: [] });
      const body = await cached('liveCards', 5000, async () => {
        const book = require('./keeper/cards').cardBook(process.env.ROUNDS, baseProvider());
        const cards = [];
        const SP = require('./keeper/stoppage');
        const kd = await SP.supportsKnockdowns(process.env.ROUNDS, baseProvider()); // knockdowns scored onchain
        const wild = await SP.supportsWildcardKnockdowns(process.env.ROUNDS, baseProvider()); // ...on wildcards too
        const lk = await SP.supportsMidRoundKo(process.env.ROUNDS, baseProvider()); // a round ends the second its lead reaches the KO
        const hot = require('./keeper/rotate').hotInfo(); // the hot fight: the two stocks trading hardest right now
        const hotI = hot.rounds === process.env.ROUNDS.toLowerCase() ? hot.card : null;
        for (const k of await book.live()) {
          const [bridgeA, bridgeB] = await book.bridges(k.i);
          const has = SP.cardHasKo(k, wild); // an older contract ignores a wildcard's ko: show it as no KO
          cards.push({ i: k.i, A: k.A || 'A', B: k.B || 'B', bo: k.bo, ko: has ? Number(k.ko) / 1e12 : 0, poolA: k.poolA, poolB: k.poolB, bridgeA, bridgeB,
            kd: kd && has, lk: lk && has, hot: k.i === hotI });
        }
        cards.sort((a, b) => b.hot - a.hot); // the hot fight first
        // the contract's live knockdown rules (owner-tunable with setKnockdowns), so the arena scans with the same ones
        // (owner settings that change a few times ever: kept 10 minutes, not re-read every 5 seconds)
        let rules = null;
        if (kd) rules = await cached('kdRules', 10 * 60 * 1000, async () => {
          try {
            const R = new (require('ethers').Contract)(process.env.ROUNDS, ['function kdBps() view returns (uint16)', 'function oneBps() view returns (uint16)', 'function upBps() view returns (uint16)', 'function countSecs() view returns (uint8)', 'function kdWin() view returns (uint8)', 'function oneWin() view returns (uint8)'], baseProvider());
            const [kdB, one, up, count, kdWin, oneWin] = (await Promise.all([R.kdBps(), R.oneBps(), R.upBps(), R.countSecs(), R.kdWin(), R.oneWin()])).map(Number);
            return { kd: kdB, one, up, count, kdWin, oneWin };
          } catch (e) { return null; /* the arena falls back to web/knockdown.js defaults */ }
        });
        return { rounds: process.env.ROUNDS.toLowerCase(), cards, rules };
      });
      return json(res, 200, { ...body, now: Date.now() / 1000 }); // the server's clock: the arena times bells by it, not the phone's
    }
    if (url.pathname === '/api/deploy-ok') {
      // Deploy window (deploy.js): true when no fight with USDC stakes is running or about to start. The deploy
      // workflow (.github/workflows/deploy.yml) waits for this before it calls Render's deploy hook.
      const body = await cached('deployOk', 5000, () => require('./deploy').deployOk({ rounds: process.env.ROUNDS, provider: baseProvider(),
        book: process.env.ROUNDS ? require('./keeper/cards').cardBook(process.env.ROUNDS, baseProvider()) : null }));
      return json(res, 200, body);
    }
    if (url.pathname === '/api/hot') {
      // The hot fight: which card it is, the pair it wants now, and the heat ranking (last-5-min trades + $ volume).
      const R = require('./keeper/rotate');
      const info = R.hotInfo();
      return json(res, 200, { ...info, config: R.hotConfig(), rule: 'heat = tx5 / busiest tx5 + vol5 / biggest vol5 on each fightable stock\'s scoring pool; top two fight' });
    }
    if (url.pathname === '/api/swaps/status') return json(res, 200, require('./swaps').status());
    // every RPC request this server sent since it started, by part of the server and method (rpcstats.js)
    if (url.pathname === '/api/telegram/status') return json(res, 200, require('./telegram').status());
    if (url.pathname === '/api/rpc/stats') return json(res, 200, require('./rpcstats').stats());
    // the keeper's fight watch: staked fights it follows, when each is next due, its backup sweep and websocket
    if (url.pathname === '/api/keeper/watch') { const W = process.env.ROUNDS && require('./keeper/watch').existing(process.env.ROUNDS); return json(res, 200, W ? W.status() : { off: true }); }
    // a player's browser just placed a bet: the keeper reads that fight now (it also hears the contract's Backed event).
    // Only a fight on a live card counts, at most once per fight every 2s.
    if (url.pathname === '/api/nudge') {
      const id = url.searchParams.get('id') || '';
      const W = process.env.ROUNDS && require('./keeper/watch').existing(process.env.ROUNDS);
      if (!W || !/^\d{1,40}$/.test(id)) return json(res, 200, { ok: false });
      const B = require('./keeper/board').existing(process.env.ROUNDS), snap = B && B.peek();
      const known = snap && snap.cards.some((k) => k.status && k.status.id === BigInt(id));
      const last = nudgedAt.get(id) || 0;
      if (known && Date.now() - last > 2000) { nudgedAt.set(id, Date.now()); if (nudgedAt.size > 200) nudgedAt.delete(nudgedAt.keys().next().value); W.nudge(id); }
      return json(res, 200, { ok: !!known });
    }
    if (url.pathname === '/api/pools') return json(res, 200, await stockPools(sym));
    // The arena's "is he getting up?" moment: would the contract stop this fight at this second? (a free eth_call)
    if (url.pathname === '/api/stoppage') {
      const id = url.searchParams.get('id') || '', sec = url.searchParams.get('sec') || '';
      if (!process.env.ROUNDS || !/^\d{1,40}$/.test(id) || !/^\d{1,2}$/.test(sec)) return json(res, 400, { error: 'id=<fight id>&sec=<0-59>' });
      const stop = await require('./keeper/stoppage').wouldStop(process.env.ROUNDS, baseProvider(), id, sec);
      return json(res, stop === null ? 503 : 200, { stop });
    }
    // How a finished fight was stopped (KO / TKO / one-hit), at which second, and the stopped round's score from the
    // pools' onchain price history (the contract stores no score for a stopped round). { result: 0 } while it is on.
    if (url.pathname === '/api/fightstop') {
      const id = url.searchParams.get('id') || '';
      if (!process.env.ROUNDS || !/^\d{1,40}$/.test(id)) return json(res, 400, { error: 'id=<fight id>' });
      const R = require('./keeper/records');
      const rounds = process.env.ROUNDS;
      const record = (fid) => { try { const b = R.read(R.fileOf(BigInt(fid), rounds)); const j = b && JSON.parse(b); return j && j.stop && j.stop.second != null ? j.stop : null; } catch (e) { return null; } };
      try {
        const body = await cached('fightstop:' + id, 2000, () => require('./keeper/stopinfo').fightStop({ rounds, provider: baseProvider(), id, record }));
        return json(res, 200, body);
      } catch (e) { return json(res, 503, { error: 'could not read the fight right now' }); }
    }
    if (url.pathname === '/api/knockdowns') return json(res, 200, require('./keeper/knockdowns').report(Object.fromEntries(url.searchParams)));
    if (url.pathname === '/api/fights') return json(res, 200, { fights: require('./keeper/records').list() });
    if (url.pathname.startsWith('/api/fights/')) {
      const body = require('./keeper/records').read(url.pathname.slice('/api/fights/'.length));
      if (!body) return json(res, 404, { error: 'no such fight record' });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(body);
    }
    if (url.pathname === '/api/keeper/gas') return json(res, 200, { wallets: require('./keeper/gas').status() });
    if (url.pathname === '/api/payouts/status') return json(res, 200, require('./keeper/payouts').status());
    if (url.pathname === '/api/swaps') {
      const list = [...new Set((url.searchParams.get('pools') || '').toLowerCase().split(','))].filter((a) => /^0x([0-9a-f]{40}|[0-9a-f]{64})(~0x[0-9a-f]{40})?$/.test(a)).slice(0, 16);
      if (!list.length) return json(res, 400, { error: 'pools=0x…,0x…' });
      const after = url.searchParams.get('after') || '';
      const S = require('./swaps'), w = Math.min(10, Math.max(0, Number(url.searchParams.get('wait')) || 0));
      if (w && /^\d+$/.test(after)) { S.swaps(list, after); await S.wait(list, after, w * 1000); } // long poll: answer on the next trade
      const since = /^\d{9,11}$/.test(url.searchParams.get('since') || '') ? Number(url.searchParams.get('since')) : null;
      return json(res, 200, S.swaps(list, /^\d+$/.test(after) ? after : '', 'viewer', since));
    }
    if (url.pathname === '/api/pair') {
      // Live price of one specific Base pool (the exact pool a KombatRounds card reads onchain).
      const addr = (url.searchParams.get('addr') || '').toLowerCase();
      if (!/^0x([0-9a-f]{40}|[0-9a-f]{64})$/.test(addr)) return json(res, 400, { error: 'bad pool address' });
      const stock = (url.searchParams.get('stock') || '').toLowerCase();
      if (stock && !/^0x[0-9a-f]{40}$/.test(stock)) return json(res, 400, { error: 'bad stock address' });
      return json(res, 200, await cached('pair' + addr + stock, 2000, async () => {
        const j = await getJSON(`https://api.dexscreener.com/latest/dex/pairs/base/${addr}`, 5000);
        const p = (j.pairs || [j.pair]).filter(Boolean)[0];
        if (!p || !(+p.priceUsd > 0)) throw new Error('pool not found');
        const base = String((p.baseToken || {}).address || '').toLowerCase(), quote = String((p.quoteToken || {}).address || '').toLowerCase();
        // the token priced: the given stock, else the side that isn't a stablecoin or a bridge token (WETH, cbBTC)
        const which = stock && (stock === base || stock === quote) ? stock : STABLES.includes(base) || BRIDGE_TOKENS.includes(base) ? quote : base;
        return { addr, p: stockUsd(p, which), sym: which === base ? p.baseToken && p.baseToken.symbol : p.quoteToken && p.quoteToken.symbol, dex: p.dexId, t: Math.floor(Date.now() / 1000) };
      }));
    }
    if (url.pathname === '/api/fighters') {
      // Ready-to-paste FIGHTERS values, each stock pinned to the pool it is scored on now (live cards: the card's pool).
      const all = (await roster()).filter((x) => x.pair && x.pair.length === 42);
      const row = (x) => `${x.t}:${x.pair}`;
      const ok = all.filter((x) => x.onCard || (ACT.fightable(ACTIVITY, x.tx1h, x.tx5) && x.volOk)).sort((a, b) => b.onCard - a.onCard || b.tx1h - a.tx1h);
      return json(res, 200, {
        cards: all.filter((x) => x.onCard).map(row).join(','),
        active: ok.map(row).join(','), // card stocks plus every stock over the trade floors (activity.js) and MIN_VOL5M_USD per 5 min on its pool
        current: FIGHTERS ? [...FIGHTERS].map(([t, pool]) => (pool ? t + ':' + pool : t)).join(',') : null,
        stocks: ok.map((x) => ({ t: x.t, pool: x.pair, quote: x.quoteSym, dex: x.dex, tx1h: x.tx1h, vol5avg: x.vol5avg, liq: x.liq, onCard: x.onCard, tier: x.tier })),
      });
    }
    if (url.pathname === '/api/roster') {
      const stocks = await roster();
      return json(res, 200, { main: MAIN_LIQ, wild: WILD_LIQ, minTx1h: MIN_TX1H, mainTx1h: MAIN_TX1H, activity: ACTIVITY, activityRule: ACT.rule(ACTIVITY),
      minVol5mUsd: MIN_VOL5, volWindowMin: VOL_WINDOW_MIN, volRule: 'vol5avg = lower of the median 5-min volume over the window and 1h volume / 12, on the scoring pool',
      belowVolFloor: stocks.filter((x) => x.pair && x.picked && !x.volOk).map((x) => ({ t: x.t, vol5avg: x.vol5avg, vol5: x.vol5, vol1h: x.vol1h, onCard: x.onCard })),
      fighters: FIGHTERS ? [...FIGHTERS].map(([t, pool]) => (pool ? t + ':' + pool : t)) : 'all', pairs: PAIRS ? [...PAIRS] : 'any',
      koBps: (({ main, pairs }) => ({ main, wild: 'none (one round)', pairs: Object.fromEntries(pairs) }))(require('./keeper/rotate').koConfig()), stocks });
    }
    if (!/^[A-Z.]{1,8}$/.test(sym)) return json(res, 400, { error: 'unknown ticker' });
    if (url.pathname === '/api/pool') return json(res, 200, await pool(sym));
    if (url.pathname === '/api/history') return json(res, 200, await poolHistory(sym));
    if (url.pathname === '/api/tape') return json(res, 200, await tape(sym));
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 502, { error: String(e.message || e) });
  }
}

const TYPES = { '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

// Standard security headers on every response. Wallet scam scanners (Blockaid in Coinbase Wallet) and
// browsers weigh these. No X-Frame-Options / frame-ancestors: the site runs as a Farcaster / Base app
// mini app inside their frames.
const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

let draining = false; // set on SIGTERM: health turns 503 while the server finishes up
// One bad request must never take the server (and the keepers running in it) down: a malformed URL such as /%E0
// used to throw out of the handler and crash the process. Errors become a 400/500 for that request only.
function fail(res, e) {
  console.error('[http]', e && e.message ? e.message : e);
  try { if (!res.headersSent) { res.writeHead(e instanceof URIError ? 400 : 500); } res.end(); } catch (e2) { /* socket gone */ }
}
const server = http.createServer((req, res) => {
  try {
    const out = route(req, res);
    if (out && typeof out.catch === 'function') out.catch((e) => fail(res, e));
  } catch (e) { fail(res, e); }
});
function route(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://x');
  // Render's health check (render.yaml healthCheckPath): cheap, no upstream calls. 503 once a shutdown has begun.
  if (url.pathname === '/healthz') {
    return json(res, draining ? 503 : 200, { ok: !draining, boot: Math.floor(require('./deploy').BOOT / 1000), commit: process.env.RENDER_GIT_COMMIT || null,
      keeperPasses: require('./keeper/shutdown').running });
  }
  if (url.pathname.startsWith('/api/tester/')) return require('./testers').handle(req, res, url, json);
  if (url.pathname.startsWith('/api/points/')) return require('./points').handle(req, res, url, json);
  if (url.pathname === '/api/plays') return json(res, 200, require('./testers').report());
  if (url.pathname === '/api/paymaster' || url.pathname === '/api/paymaster/client') return require('./paymaster').handle(req, res, url);
  if (url.pathname === '/api/voice' || url.pathname === '/api/voice/status') return require('./voice').handle(req, res, url, json, { roster });
  if (url.pathname === '/api/wallet/config') return json(res, 200, { paymaster: require('./paymaster').enabled(), quick: process.env.QUICK_BETS === '1', builder: require('./keeper/builder').suffix() });
  if (url.pathname.startsWith('/api/')) return api(url, res);
  if (url.pathname.startsWith('/og/')) return require('./fightcard').handle(req, res, url, baseProvider);
  if (url.pathname === '/fight' || url.pathname.startsWith('/fight/')) return require('./fightlink').handle(req, res, url, baseProvider);
  let p = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
  if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  if (p === ROOT || p.endsWith(path.sep)) p = path.join(ROOT, 'index.html');
  fs.readFile(p, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
    res.end(buf);
  });
}
server.keepAliveTimeout = 15000; // longer than the 10s swap long poll, so a poll never lands on a closing socket
server.listen(PORT, () => console.log('ticker-kombat on :' + PORT));

// Graceful shutdown. Render sends SIGTERM when a deploy (or restart) stops this instance and SIGKILLs 30s later.
// Keeper loops start no new pass, passes already sending a transaction get up to 20s to finish and write their
// state, the tester log is saved, and the server stops taking new connections. Browsers ride through the gap
// (their feeds retry and show RECONNECTING) and the keeper on the new instance scores any round it missed.
let stoppingOnce = false;
function shutdown(sig) {
  if (stoppingOnce) return;
  stoppingOnce = true;
  draining = true;
  const SD = require('./keeper/shutdown');
  SD.stop();
  try { if (require.cache[require.resolve('./telegram')]) require('./telegram').stop(); } catch (e) { /* flair */ }
  console.log(`[shutdown] ${sig}: ${SD.running} keeper pass(es) running; finishing up`);
  server.close(); // stop accepting; open requests (long polls end within 10s) finish on their own
  const done = (clean) => {
    try { if (require.cache[require.resolve('./testers')]) require('./testers').flush(); } catch (e) { /* best effort */ }
    try { if (require.cache[require.resolve('./points')]) require('./points').flush(); } catch (e) { /* best effort */ }
    console.log(`[shutdown] ${clean ? 'keeper idle' : 'timed out waiting for the keeper'}; exiting`);
    process.exit(0);
  };
  SD.idle(20000).then(done, () => done(false));
}
// A stray rejected promise is logged instead of exiting Node mid-fight. (A true uncaught exception still exits, so Render restarts a broken process.)
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack ? e.stack : e));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// One-minute USDC rounds need a snapshot every ~30s while a round with bets is running.
// The keeper runs here when configured. Rounds nobody advances become refundable on their own.
// The live contract's shared reads (keeper/cards.js card book, keeper/board.js fight board), each on a provider of its
// own so /api/rpc/stats shows what they cost. Created before the loops that share them.
if (process.env.ROUNDS) {
  try {
    const RS = require('./rpcstats'), url = process.env.BASE_RPC || 'https://mainnet.base.org';
    const book = require('./keeper/cards').cardBook(process.env.ROUNDS, RS.provider(url, 'card book'));
    require('./keeper/board').fightBoard(process.env.ROUNDS, RS.provider(url, 'fight board'), { book });
  } catch (e) { console.log('[board] not started:', e.message); }
}
if (process.env.ROUNDS && process.env.KEEPER_PRIVATE_KEY) {
  try {
    require('./keeper/rounds').startKeeper({ rounds: process.env.ROUNDS, key: process.env.KEEPER_PRIVATE_KEY, rpc: process.env.BASE_RPC || undefined });
  } catch (e) {
    console.log('[keeper] not started:', e.message);
  }
}
// After a Rounds redeploy, ROUNDS_DRAIN lists the earlier contract(s) (paused, so no new bets): the keeper keeps
// scoring their fights that were already staked, and payouts keeps refunding and sweeping them. Remove it once drained.
const ROUNDS_DRAIN = require('./contracts').drainRounds();
if (ROUNDS_DRAIN.length && process.env.KEEPER_PRIVATE_KEY) {
  for (const old of ROUNDS_DRAIN) {
    try {
      require('./keeper/rounds').startKeeper({ rounds: old, key: process.env.KEEPER_PRIVATE_KEY, rpc: process.env.BASE_RPC || undefined, everyMs: +process.env.DRAIN_EVERY_MS || 15000, drain: true });
    } catch (e) {
      console.log('[keeper] drain not started:', e.message);
    }
  }
}

// Fight records: a permanent log of every real-money fight's trades, moves, rounds and result (keeper/records.js).
if (process.env.ROUNDS && process.env.RECORDS !== 'off') {
  try {
    require('./keeper/records').startRecords({ rounds: process.env.ROUNDS, rpc: process.env.BASE_RPC || undefined, stockPools, roster });
  } catch (e) {
    console.log('[records] not started:', e.message);
  }
}

// Knockdown dry run: replays the live cards' pools second by second to show how often knockdowns, TKOs and
// one-hit KOs would happen (GET /api/knockdowns). Read-only; no transactions.
if (process.env.ROUNDS && process.env.KD_COUNTER !== 'off') {
  try {
    require('./keeper/knockdowns').startKnockdowns({ rounds: process.env.ROUNDS, provider: require('./rpcstats').provider(process.env.BASE_RPC || 'https://mainnet.base.org', 'kd-counter') });
  } catch (e) {
    console.log('[knockdowns] not started:', e.message);
  }
}

// Marathon races need start/finish snapshots and an odds mark every couple of minutes while betting is open.
// Card rotation: at most 4 regular live USDC cards; a card with no wagers for a window rotates out for the best unused
// pair. Plus the hot fight (fifth slot, once the contract's maxLive is 5): always the two hottest stocks right now.
if (process.env.ROUNDS && process.env.KEEPER_PRIVATE_KEY && process.env.ROTATE !== 'off') {
  try {
    require('./keeper/rotate').startRotation({ rounds: process.env.ROUNDS, key: process.env.KEEPER_PRIVATE_KEY, roster, rpc: process.env.BASE_RPC || undefined, pairs: PAIRS,
      idleWindows: +process.env.ROTATE_IDLE_WINDOWS || 1,
      hot: require('./keeper/rotate').hotConfig(), hotFile: path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'hot-card.json'),
      maxPerHour: process.env.ROTATE_MAX_PER_HOUR !== undefined && process.env.ROTATE_MAX_PER_HOUR !== '' ? Math.max(0, +process.env.ROTATE_MAX_PER_HOUR || 0) : 4,
      afterFights: process.env.ROTATE_AFTER_FIGHTS !== undefined && process.env.ROTATE_AFTER_FIGHTS !== '' ? Math.max(0, +process.env.ROTATE_AFTER_FIGHTS || 0) : 3 });
  } catch (e) {
    console.log('[rotate] not started:', e.message);
  }
}
// Paused while Marathon is hidden (David, Dec 20 2026: "we don't even use it right now"): its hidden keeper and the
// house's race checks made most of the Alchemy requests for no races. MARATHON_VISIBLE=1 or MARATHON_KEEPER=on brings
// both back. Payouts still watch the Marathon contract (one shared log query), so any leftover refund is still sent.
const MARATHON_ON = !!process.env.MARATHON && (process.env.MARATHON_VISIBLE === '1' || process.env.MARATHON_KEEPER === 'on');
if (process.env.MARATHON && !MARATHON_ON) console.log('[marathon] keeper paused (Marathon hidden; set MARATHON_KEEPER=on to run it)');
if (MARATHON_ON && process.env.KEEPER_PRIVATE_KEY) {
  try {
    require('./keeper/marathon').startMarathonKeeper({ marathon: process.env.MARATHON, key: process.env.KEEPER_PRIVATE_KEY, rpc: process.env.BASE_RPC || undefined,
      onlyStaked: process.env.MARATHON_VISIBLE !== '1' }); // hidden: no gas on empty races
  } catch (e) {
    console.log('[marathon] not started:', e.message);
  }
}

// Auto-payouts: refunds go straight back to players; winnings left unclaimed for 24h are sent to the
// winner's wallet (see keeper/payouts.js). Players still collect wins themselves first.
if (process.env.KEEPER_PRIVATE_KEY && (process.env.ROUNDS || process.env.MARATHON) && process.env.PAYOUTS !== 'off') {
  try {
    require('./keeper/payouts').startPayouts({ key: process.env.KEEPER_PRIVATE_KEY, rounds: process.env.ROUNDS, marathon: process.env.MARATHON, drain: ROUNDS_DRAIN, rpc: process.env.BASE_RPC || undefined });
  } catch (e) {
    console.log('[payouts] not started:', e.message);
  }
}

// House seed: back the empty side of one-sided fights and races with a small stake (see keeper/house.js).
if (process.env.HOUSE_PRIVATE_KEY && (process.env.ROUNDS || MARATHON_ON)) {
  try {
    require('./keeper/house').startHouse({
      key: process.env.HOUSE_PRIVATE_KEY,
      rounds: process.env.ROUNDS,
      marathon: MARATHON_ON ? process.env.MARATHON : undefined,
      rpc: process.env.BASE_RPC || undefined,
      seedUsd: +process.env.HOUSE_SEED || 0.5,
      dailyCapUsd: +process.env.HOUSE_DAILY_CAP || 10,
    });
  } catch (e) {
    console.log('[house] not started:', e.message);
  }
}

require('./leaderboard').startLeaderboard();
// Points bets on real fights settle from the contract's result (points.js).
try { require('./points').start(); } catch (e) { console.error('[points] not started:', e.message); }

// Telegram community bot (telegram.js): fight news to the group, /points and leaderboard commands. Flair: it only
// listens to the keeper's fight watch and never blocks anything; off unless TELEGRAM_BOT_TOKEN is set.
if (process.env.TELEGRAM_BOT_TOKEN) {
  try { require('./telegram').start(); } catch (e) { console.log('[telegram] not started:', e.message); }
}
