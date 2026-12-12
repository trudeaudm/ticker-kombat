// A websocket log subscription (eth_subscribe "logs") with reconnect, for the keeper's contract events.
// The URL is BASE_WSS, or derived from an Alchemy / QuickNode BASE_RPC (same host and key, wss://), like the trade feed.
// BASE_WSS=off or no such URL: no socket, and the caller's safety sweep carries everything.
const RS = require('../rpcstats');

function wssUrl(env = process.env) {
  const v = (env.BASE_WSS || '').trim();
  if (v === 'off') return null;
  if (/^wss?:\/\//.test(v)) return v;
  try {
    const u = new URL(env.BASE_RPC || '');
    if (u.protocol === 'https:' && /(^|\.)(alchemy\.com|quiknode\.pro)$/.test(u.hostname)) { u.protocol = 'wss:'; return u.toString(); }
  } catch (e) { /* no BASE_RPC */ }
  return null;
}

/**
 * Subscribe to `filter` logs. onLog(log) for each log; onUp() after every (re)subscribe, so the caller can sweep for
 * whatever happened while it was down. Returns { live(), stop(), status() }.
 */
function logSocket({ url = wssUrl(), filter, onLog, onUp = () => {}, who = 'events ws', log = console.log, quietMs = 60000 }) {
  const S = { sock: null, live: false, retry: 1000, timer: null, ping: null, lastAt: 0, connects: 0, drops: 0, msgs: 0, lastErr: '', stopped: false, rid: 0, calls: new Map() };
  if (!url) return { live: () => false, stop() {}, status: () => ({ off: 'no websocket URL (BASE_WSS, or an Alchemy / QuickNode BASE_RPC)' }) };
  const WS = globalThis.WebSocket || (() => { try { return require('ws'); } catch (e) { return null; } })();
  if (!WS) return { live: () => false, stop() {}, status: () => ({ off: 'no WebSocket support in this Node' }) };

  const call = (method, params, ms = 10000) => new Promise((resolve, reject) => {
    if (!S.sock || S.sock.readyState !== 1) return reject(new Error('socket not open'));
    const id = ++S.rid;
    RS.note(url, who, method, 1, params);
    const t = setTimeout(() => { S.calls.delete(id); reject(new Error(method + ' timed out')); }, ms);
    S.calls.set(id, { resolve, reject, t });
    try { S.sock.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); } catch (e) { clearTimeout(t); S.calls.delete(id); reject(e); }
  });
  const drop = (why) => {
    const s = S.sock;
    if (!s) return;
    S.sock = null;
    if (S.live) { S.drops++; log(`[events] websocket dropped (${why}); safety sweeps carry the keeper until it is back`); }
    S.live = false; S.lastErr = why;
    clearInterval(S.ping); S.ping = null;
    for (const [, c] of S.calls) { clearTimeout(c.t); c.reject(new Error('socket closed')); }
    S.calls.clear();
    try { s.close(); } catch (e) { /* closed */ }
    again();
  };
  const again = () => {
    if (S.stopped || S.timer) return;
    S.timer = setTimeout(() => { S.timer = null; start(); }, S.retry);
    S.retry = Math.min(S.retry * 2, 60000);
  };
  function start() {
    if (S.stopped || S.sock) return;
    let s;
    try { s = new WS(url); } catch (e) { S.lastErr = String(e.message || e); return again(); }
    S.sock = s;
    const opening = setTimeout(() => { if (S.sock === s && !S.live) drop('connect timed out'); }, 10000);
    s.onopen = async () => {
      if (S.sock !== s) return;
      clearTimeout(opening);
      try {
        await call('eth_subscribe', ['logs', filter]);
        if (S.sock !== s) return;
        S.live = true; S.retry = 1000; S.connects++; S.lastAt = Date.now();
        // a quiet socket (no events for quietMs) is asked once, so a silently stalled one is noticed
        S.ping = setInterval(() => {
          if (Date.now() - S.lastAt < quietMs) return;
          call('eth_blockNumber', []).then(() => { S.lastAt = Date.now(); }, (e) => drop('keepalive: ' + (e.message || e)));
        }, Math.max(5000, quietMs / 2));
        try { onUp(); } catch (e) { /* the caller's problem */ }
      } catch (e) { drop('subscribe: ' + (e.message || e)); }
    };
    s.onmessage = (m) => {
      if (S.sock !== s) return;
      let j;
      try { j = JSON.parse(String(m.data)); } catch (e) { return; }
      S.msgs++; S.lastAt = Date.now();
      if (j.method === 'eth_subscription' && j.params && j.params.result) {
        RS.note(url, who, 'eth_subscription (pushed log)');
        try { onLog(j.params.result); } catch (e) { log('[events] log not handled:', e.message || e); }
        return;
      }
      const c = j.id != null && S.calls.get(j.id);
      if (!c) return;
      S.calls.delete(j.id); clearTimeout(c.t);
      if (j.error) c.reject(new Error(j.error.message || 'rpc error')); else c.resolve(j.result);
    };
    s.onerror = (e) => { if (S.sock === s) S.lastErr = String((e && (e.message || (e.error && e.error.message))) || 'socket error'); };
    s.onclose = () => { clearTimeout(opening); if (S.sock === s) drop(S.lastErr || 'closed'); };
  }
  start();
  return {
    live: () => S.live,
    stop() { S.stopped = true; clearTimeout(S.timer); const s = S.sock; S.sock = null; S.live = false; clearInterval(S.ping); try { if (s) s.close(); } catch (e) { /* closed */ } },
    status: () => ({ host: new URL(url).host, live: S.live, connects: S.connects, drops: S.drops, messages: S.msgs, lastMsgAgoS: S.lastAt ? Math.round((Date.now() - S.lastAt) / 1000) : null, lastErr: S.lastErr || undefined }),
  };
}

module.exports = { logSocket, wssUrl };
