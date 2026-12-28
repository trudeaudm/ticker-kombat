// The caller's address, for per-IP rate limits (testers.js, voice.js).
//
// X-Forwarded-For can't be used: Render only appends to whatever the caller sent, so its first entry is the
// caller's choice and a new made-up value per request gets around any limit. Every request to Render passes
// through its Cloudflare edge, which sets CF-Connecting-IP itself. That header is trusted only on Render (RENDER
// is set there); anywhere else a caller could send it. Without it the socket address is used, which on Render is
// a shared proxy: limits then get stricter, never looser.
const net = require('net');

let warned = false;

/** One IPv6 customer usually holds a whole /64, so those addresses count as one caller. */
function group(ip) {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (net.isIP(ip) !== 6) return ip;
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':') + '::/64';
}

function clientIp(req) {
  if (process.env.RENDER) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (net.isIP(cf)) return group(cf);
    if (!warned) { warned = true; console.warn('[clientip] no CF-Connecting-IP on a request: rate limiting by proxy address'); }
  }
  return group(String((req.socket && req.socket.remoteAddress) || ''));
}

module.exports = { clientIp };
