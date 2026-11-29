// Ticker Kombat web server: serves web/ and a tiny same-origin price API.
// No dependencies (Node 18+). Prices come from Yahoo Finance's public chart endpoint,
// cached server-side so every player shares one upstream request.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, 'web');
const PORT = process.env.PORT || 10000;
const TICKERS = new Set(['NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'GOOGL', 'AMZN', 'MSTR']);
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

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function api(url, res) {
  const sym = (url.searchParams.get('sym') || '').toUpperCase();
  if (!TICKERS.has(sym)) return json(res, 400, { error: 'unknown ticker' });
  try {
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
