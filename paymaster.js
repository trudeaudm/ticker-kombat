// Gas sponsorship for Base Account players (ERC-7677 paymaster proxy), so bets need no ETH.
//
// The real paymaster endpoint (e.g. Coinbase Developer Platform > Paymaster, Base mainnet) lives only in
// the PAYMASTER_URL env var on Render. Browsers and the Base Account wallet call /api/paymaster here,
// and this file forwards a request only when every call in the user operation goes to Ticker Kombat
// contracts, USDC, or Base Account's own spend-permission plumbing. Per-wallet and daily caps bound
// what anyone can spend from the gas budget. Without PAYMASTER_URL the feature is off and players
// pay their own (tiny) Base gas as before.
const { Interface } = require('ethers');

const UPSTREAM = process.env.PAYMASTER_URL || '';
const DAILY_CAP = +process.env.PAYMASTER_DAILY_CAP || 1000; // sponsored operations per UTC day, all players
const WALLET_CAP = +process.env.PAYMASTER_WALLET_CAP || 40; // sponsored operations per wallet per UTC day
const BASE = 8453;

const lc = (a) => String(a || '').toLowerCase();
const ALLOW = new Set([
  '0x938bc45ef6c0ad5b50a72b6c8528da0b6bcfcb3e', // KombatArena
  '0x06ffab216e0245d12665a8b7a32c706057c92a41', // KombatRounds (first, claims only)
  '0x237dbd608d1647311e869244cbeb5d7f90cce53e', // KombatMarathon (first, claims only)
  '0x4a19b861cd2f99fc9662d8154340bb337ef588ed', // KombatRounds (auto-payouts, retired)
  '0x02898c270050efadf610ac041fa01fa87ea87576', // KombatRounds (fixed windows, retired)
  '0xc2e3f3a25e89b09bed63c0c06f8342c9b2868298', // KombatRounds (single-pool start-to-end scoring, retired)
  '0x90e3f99a9151aee3f72a23651890991b74dbc8b2', // KombatRounds (rotating cards, WETH bridge pools, retired: claims)
  '0x010dbe357455a08693b4d13ed6784e7a934b8910', // KombatRounds (equal shares, 5% fee, retired: claims)
  '0x80da8bf62091a2a3346d8010c785b82d355942c4', // KombatRounds (knockdowns, retired: claims)
  '0xbafdca1211f86f955b56ceaa56093136c82e9d3f', // KombatRounds (mid-round KOs, wildcard knockdowns)
  '0xa6f810a42b577e76ffb2f0e9542c2223b18232b7', // KombatMarathon (auto-payouts)
  '0xfe70f02c632d819d6e63c13b95d0097d0bd4868e', // StockSwapper (stock rewards)
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC on Base
  '0xf85210b21cc50302f477ba56686d2019dc9b67ad', // Base Account SpendPermissionManager
  '0xba5ed110efdba3d005bfc882d75358acbbb85842', // Base Account (Coinbase Smart Wallet) factory
  process.env.ROUNDS, process.env.MARATHON, process.env.SWAPPER,
  ...(process.env.PAYMASTER_ALLOW || '').split(','),
].map(lc).filter((a) => /^0x[0-9a-f]{40}$/.test(a)));

// Smart account entry points: Base Account / Coinbase Smart Wallet use execute and executeBatch.
const ACCT = new Interface([
  'function execute(address target, uint256 value, bytes data)',
  'function executeBatch((address target, uint256 value, bytes data)[] calls)',
]);

/** Throws unless every call in a smart account's callData is one we sponsor. Sub accounts that are
 *  funded through the player's main Base Account arrive nested one level deep, so recurse once. */
function check(callData, depth = 0) {
  let calls;
  try {
    const tx = ACCT.parseTransaction({ data: callData });
    if (!tx) throw 0;
    calls = tx.name === 'execute' ? [[tx.args[0], tx.args[1], tx.args[2]]] : tx.args[0].map((c) => [c[0], c[1], c[2]]);
  } catch (e) {
    throw new Error('unsupported call ' + String(callData).slice(0, 10));
  }
  if (!calls.length) throw new Error('empty batch');
  for (const [to, value, data] of calls) {
    if (value > 0n) throw new Error('ETH transfers are not sponsored');
    if (ALLOW.has(lc(to))) continue;
    if (depth < 1) { check(data, depth + 1); continue; } // a call into the player's own sub account
    throw new Error('target not sponsored ' + lc(to));
  }
}

// Recent sponsorship failures (ours or the upstream paymaster's), so a failed sponsored bet can fall back
// to a normal transaction and GET /api/paymaster shows why sponsorship failed (e.g. a contract missing from
// the CDP allowlist, or a CDP per-user limit). Kept in memory only.
const FAILS = [];
const failedFor = new Map(); // sender -> time of its last failure
function noteFail(sender, method, msg, upstream) {
  const t = Date.now();
  if (sender) failedFor.set(sender, t);
  FAILS.push({ t: new Date(t).toISOString(), who: sender ? sender.slice(0, 6) + '…' + sender.slice(-4) : '', method, upstream: !!upstream, error: String(msg || '').slice(0, 300) });
  if (FAILS.length > 30) FAILS.shift();
  if (failedFor.size > 5000) failedFor.clear();
}
/** True when sponsorship failed for this smart account in the last few minutes. */
function recentlyFailed(sender, ms = 10 * 60 * 1000) { const t = failedFor.get(lc(sender)); return !!t && Date.now() - t < ms; }
function status(url) {
  const who = url && url.searchParams.get('who');
  if (who) return { enabled: !!UPSTREAM, failed: recentlyFailed(who) };
  return { enabled: !!UPSTREAM, day: used.day, sponsored: used.total, recent: FAILS.slice().reverse(), wallets: WALLET_ERRS.slice().reverse() };
}

// Failed wager attempts reported by browsers: what the wallet said and which capabilities it reported.
// No addresses are kept, only the error and the wallet's capability flags, for diagnosing wallet quirks.
const WALLET_ERRS = [];
const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
function noteClient(b) {
  b = b || {};
  WALLET_ERRS.push({ t: new Date().toISOString(), where: clip(b.where, 20), code: clip(b.code, 12), error: clip(b.error, 300),
    kind: clip(b.kind, 12), caps: clip(b.caps, 300), sponsored: !!b.sponsored, atomic: !!b.atomic, linked: !!b.linked, ua: clip(b.ua, 160) });
  if (WALLET_ERRS.length > 30) WALLET_ERRS.shift();
}

const used = { day: '', total: 0, wallets: new Map() };
function capped(sender, count) {
  const d = new Date().toISOString().slice(0, 10);
  if (used.day !== d) { used.day = d; used.total = 0; used.wallets.clear(); }
  const n = used.wallets.get(sender) || 0;
  if (used.total >= DAILY_CAP) return 'daily gas budget used up, try again tomorrow';
  if (n >= WALLET_CAP) return 'free gas limit reached for this wallet today';
  if (count) { used.total++; used.wallets.set(sender, n + 1); }
  return '';
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
};

async function readBody(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 65536) throw new Error('too large'); }
  return JSON.parse(s || '{}');
}

/** Handles /api/paymaster (POST JSON-RPC from the wallet) and its CORS preflight. */
async function handle(req, res, url) {
  const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS }); res.end(JSON.stringify(body)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method === 'GET') return reply(200, status(url));
  if (url && url.pathname === '/api/paymaster/client') {
    try { noteClient(await readBody(req)); } catch (e) {}
    return reply(200, { ok: true });
  }
  if (!UPSTREAM) return reply(404, { error: 'gas sponsorship is off' });
  if (req.method !== 'POST') return reply(405, { error: 'POST only' });
  let msg;
  try { msg = await readBody(req); } catch (e) { return reply(400, { error: 'bad request' }); }
  const id = msg && msg.id != null ? msg.id : 1;
  const op0 = (msg && Array.isArray(msg.params) && msg.params[0]) || {};
  const fail = (m) => { console.log('[paymaster] refused:', m); noteFail(lc(op0.sender), msg && msg.method, m, false); reply(200, { jsonrpc: '2.0', id, error: { code: -32000, message: m } }); };
  if (!msg || Array.isArray(msg)) return fail('batch requests not supported');
  const method = msg.method;
  if (method !== 'pm_getPaymasterStubData' && method !== 'pm_getPaymasterData') return fail('method not supported');
  const [op, , chainId] = msg.params || [];
  if (!op || Number(chainId) !== BASE) return fail('Base mainnet only');
  try { check(op.callData); } catch (e) { return fail(e.message); }
  const why = capped(lc(op.sender), method === 'pm_getPaymasterData');
  if (why) return fail(why);
  try {
    const r = await fetch(UPSTREAM, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg), signal: AbortSignal.timeout(10000) });
    const text = await r.text();
    let err = r.ok ? '' : 'HTTP ' + r.status + ' ' + text.slice(0, 200);
    try { const j = JSON.parse(text); if (j && j.error) err = j.error.message || JSON.stringify(j.error); } catch (e) { if (!err) err = 'bad upstream reply'; }
    if (err) { console.log('[paymaster] upstream error for', lc(op.sender), method + ':', err); noteFail(lc(op.sender), method, err, true); }
    res.writeHead(r.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS });
    res.end(text);
  } catch (e) {
    fail('paymaster unavailable: ' + (e && e.message));
  }
}

module.exports = { handle, enabled: () => !!UPSTREAM, check, recentlyFailed, noteFail, noteClient, status };
