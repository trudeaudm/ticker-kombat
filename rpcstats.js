// RPC request counter: every JSON-RPC request this server sends to Base, by part of the server ("who") and method,
// so the Alchemy bill can be traced to the loop that runs it up. GET /api/rpc/stats.
//
// Counted where the request leaves: the shared ethers provider below (each call inside an ethers JSON-RPC batch is
// one request, as Alchemy counts them), the raw fetch helpers (swaps.js, leaderboard.js, keeper/payouts.js), the
// trade feed's websocket calls, and log notifications Alchemy pushes over the websocket (listed apart: they are
// pushed, not requested). Only requests to BASE_RPC / BASE_WSS (the paid endpoint) are in "alchemy"; requests to
// public fallback endpoints are counted under "public".
const START = Date.now();
const counts = new Map(); // "endpoint|who|method" -> n
const recent = []; // [minute, n] for the paid endpoint, last 60 minutes
const SEL = new Map(); // 4-byte selector -> function name, for eth_call breakdowns

const paidHosts = () => {
  const hosts = new Set();
  for (const v of [process.env.BASE_RPC, process.env.BASE_WSS]) { try { if (v) hosts.add(new URL(v).host); } catch (e) { /* not a URL */ } }
  return hosts;
};
let PAID = null;
function endpointOf(url) {
  PAID ||= paidHosts();
  try { return PAID.has(new URL(String(url)).host) ? 'alchemy' : 'public'; } catch (e) { return 'public'; }
}

/** Name the 4-byte selectors of an ABI (ethers Interface or human-readable fragments), so eth_calls read by name. */
function nameSelectors(abi) {
  try {
    const { ethers } = require('ethers');
    const I = abi instanceof ethers.Interface ? abi : new ethers.Interface(abi);
    I.forEachFunction((f) => { if (!SEL.has(f.selector)) SEL.set(f.selector, f.name); });
  } catch (e) { /* stats only */ }
}

function note(url, who, method, n = 1, params) {
  try {
    const ep = typeof url === 'string' && (url === 'alchemy' || url === 'public') ? url : endpointOf(url);
    let m = method;
    if (method === 'eth_call' && params && params[0] && typeof params[0].data === 'string') {
      const s = params[0].data.slice(0, 10).toLowerCase();
      m = 'eth_call ' + (SEL.get(s) || s);
    }
    const k = `${ep}|${who}|${m}`;
    counts.set(k, (counts.get(k) || 0) + n);
    if (ep === 'alchemy') {
      const min = Math.floor(Date.now() / 60000);
      if (!recent.length || recent[recent.length - 1][0] !== min) { recent.push([min, 0]); while (recent.length > 61) recent.shift(); }
      recent[recent.length - 1][1] += n;
    }
  } catch (e) { /* counting must never break a request */ }
}

/** An ethers JsonRpcProvider that counts what it sends. who: which part of the server it serves. */
function provider(url, who) {
  const { ethers } = require('ethers');
  class Counting extends ethers.JsonRpcProvider {
    async _send(payload) {
      for (const p of Array.isArray(payload) ? payload : [payload]) note(url, who, p.method, 1, p.params);
      return super._send(payload);
    }
  }
  return new Counting(url, 8453, { staticNetwork: true });
}

function stats() {
  const up = (Date.now() - START) / 1000;
  const out = { since: new Date(START).toISOString(), upMinutes: +(up / 60).toFixed(1), alchemy: { total: 0, perDayAtThisRate: 0, lastHourPerMin: [], byWho: {}, byMethod: {} }, public: { total: 0, byWho: {} } };
  const rows = [];
  for (const [k, n] of counts) {
    const [ep, who, m] = k.split('|');
    const E = out[ep];
    E.total += n;
    E.byWho[who] = (E.byWho[who] || 0) + n;
    if (ep === 'alchemy') { E.byMethod[m] = (E.byMethod[m] || 0) + n; rows.push({ who, method: m, n, perDay: Math.round((n / Math.max(up, 1)) * 86400) }); }
  }
  const A = out.alchemy;
  A.perDayAtThisRate = Math.round((A.total / Math.max(up, 1)) * 86400);
  const now = Math.floor(Date.now() / 60000);
  const full = recent.filter(([m]) => m < now && m >= now - 60);
  A.lastHourPerMin = full.map(([, n]) => n);
  A.perDayLastHour = full.length ? Math.round((full.reduce((s, [, n]) => s + n, 0) / full.length) * 1440) : null;
  const sortObj = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
  A.byWho = sortObj(A.byWho); A.byMethod = sortObj(A.byMethod); out.public.byWho = sortObj(out.public.byWho);
  A.top = rows.sort((a, b) => b.n - a.n).slice(0, 40);
  out.note = 'Requests this server sent since it started (a deploy resets them). websocket pushes (eth_subscription) are what Alchemy sent us, listed apart. perDayAtThisRate extrapolates from uptime; perDayLastHour from the last full hour.';
  return out;
}

module.exports = { note, provider, stats, nameSelectors, endpointOf };
