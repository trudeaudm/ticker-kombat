// Ticker Kombat web server: serves web/ and a tiny same-origin price API.
// No dependencies (Node 18+). Prices come from Yahoo Finance's public chart endpoint,
// cached server-side so every player shares one upstream request.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, 'web');
const PORT = process.env.PORT || 10000;
const TICKERS = new Set(['NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'GOOGL', 'AMZN', 'MSTR']);
// Pool tiers (USD liquidity of the deepest pool): main card, wildcard (thin, swingier), or not allowed.
const MAIN_LIQ = +process.env.MAIN_LIQ || 250000;
const WILD_LIQ = +process.env.WILD_LIQ || 25000;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const cache = new Map();

async function chart(sym, range, ttlMs) {
  const key = sym + range;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    let lastErr;
    for (const host of ['query1', 'query2']) {
      try {
        const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${sym}?range=${range}&interval=1m&includePrePost=false`, {
          headers: { 'User-Agent': UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(6000),
        });
        if (!r.ok) throw new Error(`${host} HTTP ${r.status}`);
        const j = await r.json();
        const res = j.chart && j.chart.result && j.chart.result[0];
        if (!res) throw new Error(`${host} empty`);
        cache.set(key, { at: Date.now(), data: res });
        return res;
      } catch (e) {
        lastErr = e;
      }
    }
    cache.delete(key);
    throw lastErr;
  })();
  cache.set(key, { ...(hit || {}), pending });
  return pending;
}

async function getJSON(url, ms = 8000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${new URL(url).hostname} HTTP ${r.status}`);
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

// Coinbase tokenized stocks on Base, each with its deepest DEX pool (via DexScreener), tiered by liquidity.
function roster() {
  return cached('roster', 10 * 60 * 1000, async () => {
    const list = await getJSON('https://api.coinbase.com/v1/tokenized-stocks');
    const toks = (Array.isArray(list) ? list : Object.values(list).find(Array.isArray) || [])
      .filter((t) => t && t.contract_address && t.symbol);
    const out = [];
    for (let i = 0; i < toks.length; i += 30) {
      const chunk = toks.slice(i, i + 30);
      const pairs = await getJSON('https://api.dexscreener.com/tokens/v1/base/' + chunk.map((t) => t.contract_address).join(','));
      for (const t of chunk) {
        const a = t.contract_address.toLowerCase();
        const best = (pairs || [])
          .filter((p) => p.baseToken && p.baseToken.address.toLowerCase() === a && p.priceUsd)
          .sort((x, y) => ((y.liquidity || {}).usd || 0) - ((x.liquidity || {}).usd || 0))[0];
        const liq = best ? (best.liquidity || {}).usd || 0 : 0;
        out.push({
          t: t.symbol.replace(/c$/, ''), name: t.name, addr: t.contract_address,
          pair: best ? best.pairAddress : null, dex: best ? best.dexId : null, liq: Math.round(liq),
          p: best ? +best.priceUsd : t.nav_price ? +t.nav_price : null,
          tier: liq >= MAIN_LIQ ? 'main' : liq >= WILD_LIQ ? 'wild' : 'none',
        });
      }
    }
    return out;
  });
}

function pool(sym) {
  return cached('pool' + sym, 2000, async () => {
    const r = (await roster()).find((x) => x.t === sym);
    if (!r || !r.pair || r.tier === 'none') throw new Error('no eligible pool');
    const j = await getJSON(`https://api.dexscreener.com/latest/dex/pairs/base/${r.pair}`, 5000);
    const p = (j.pairs || [j.pair])[0];
    return { sym, p: +p.priceUsd, liq: Math.round((p.liquidity || {}).usd || 0), dex: p.dexId, tier: r.tier, t: Math.floor(Date.now() / 1000) };
  });
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function api(url, res) {
  const sym = (url.searchParams.get('sym') || '').toUpperCase();
  try {
    if (url.pathname === '/api/roster') return json(res, 200, { main: MAIN_LIQ, wild: WILD_LIQ, stocks: await roster() });
    if (!/^[A-Z.]{1,8}$/.test(sym)) return json(res, 400, { error: 'unknown ticker' });
    if (url.pathname === '/api/pool') return json(res, 200, await pool(sym));
    if (!TICKERS.has(sym) && !(await roster().catch(() => [])).some((x) => x.t === sym)) return json(res, 400, { error: 'unknown ticker' });
    if (url.pathname === '/api/quote') {
      const c = await chart(sym, '1d', 1500);
      const m = c.meta;
      const reg = m.currentTradingPeriod && m.currentTradingPeriod.regular;
      const now = Date.now() / 1000;
      return json(res, 200, {
        sym, p: m.regularMarketPrice, t: m.regularMarketTime,
        open: !!reg && now >= reg.start && now < reg.end && now - m.regularMarketTime < 300,
      });
    }
    if (url.pathname === '/api/history') {
      const c = await chart(sym, '5d', 5 * 60 * 1000);
      const t = [], cl = [];
      const close = (c.indicators.quote[0] || {}).close || [];
      (c.timestamp || []).forEach((ts, i) => { if (close[i] != null) { t.push(ts); cl.push(+close[i].toFixed(4)); } });
      return json(res, 200, { sym, t, c: cl });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 502, { error: String(e.message || e) });
  }
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) return api(url, res);
  let p = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
  if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  if (p === ROOT || p.endsWith(path.sep)) p = path.join(ROOT, 'index.html');
  fs.readFile(p, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
    res.end(buf);
  });
}).listen(PORT, () => console.log('ticker-kombat on :' + PORT));
