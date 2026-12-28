// Tester rewards: logs free points fights per wallet so early testers can be rewarded later.
// Data lives in DATA_DIR (a Render persistent disk at /var/data in production) as one JSON file.
//
// Anti-farming: a wallet signs one message to open a session, the server hands out a fight ticket
// when a fight starts, and only accepts its result after a realistic fight time. One open ticket per
// wallet, a daily cap on logged fights, and per-IP rate limits. XP is computed server-side; the
// client only reports win / lose / draw / KO.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'testers.json');
const MIN_FIGHT_MS = 6000; // fastest real KO is a few ticks after the 2s intro
const MAX_FIGHT_MS = 10 * 60 * 1000;
const DAILY_FIGHTS = 150;
const XP = { fight: 10, win: 10, ko: 5 };
// Referral bonuses in play points (the arena's PTS balance; everyone starts with 1000). The browser
// adds any bonusPts it hasn't credited yet when it reads the wallet's stats.
const REF_PTS = { referrer: 4000, referred: 2000 };
// Airdrop standing (David, Dec 4 2026): volume, not balance. Points wagered + points won, plus USDC
// wagered + USDC collected onchain (leaderboard.js), with $1 of USDC worth AIRDROP_USDC_RATE points.
const USDC_RATE = Number(process.env.AIRDROP_USDC_RATE) || 10000; // David, Dec 4 2026: $1 = 10,000 points
// Reward cap (David, Dec 13 2026): points volume past this earns nothing more toward the airdrop. 0 = no cap.
const MAX_PTS = process.env.AIRDROP_MAX_PTS != null && process.env.AIRDROP_MAX_PTS !== '' ? Number(process.env.AIRDROP_MAX_PTS) || 0 : 250000;
const SESSION_MS = 30 * 86400000; // a sign-in lasts 30 days, then the wallet signs again (free); points and stats are kept
const REFS_PER_DAY = 10; // most referral bonuses one wallet can earn in a UTC day

let db = { wallets: {}, sessions: {} };
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* first run */ }
db.wallets ||= {}; db.sessions ||= {}; db.daily ||= {};
db.sessionExp ||= {}; // token -> expiry (ms), beside sessions so that map keeps its token -> wallet shape
let dirty = false;
// Sign-ins from before expiry existed get one full term from the first start with this code.
for (const t of Object.keys(db.sessions)) if (!db.sessionExp[t]) { db.sessionExp[t] = Date.now() + SESSION_MS; dirty = true; }
// Only opted-in wallets are tracked. Anonymous per-browser counts (PR #123) were dropped; clear their file.
try { fs.unlinkSync(path.join(DIR, 'plays.json')); } catch (e) { /* not there */ }

function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(db));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[testers] save failed:', e.message); dirty = true; }
}
setInterval(flush, 5000).unref();
// server.js saves this log on SIGTERM as part of its graceful shutdown.

const nonces = new Map(); // nonce -> expiry
const tickets = new Map(); // addr -> {fid, at}
const hits = new Map(); // ip -> [timestamps]

function limited(ip, n = 60) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v[v.length - 1] >= 60000) hits.delete(k);
  return arr.length > n;
}
const message = (nonce) => `Ticker Kombat tester\n\nSign to log your free points fights for future tester rewards. This costs nothing and sends no transaction.\n\nNonce: ${nonce}`;
const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const isAddr = (a) => /^0x[0-9a-f]{40}$/.test(a);

function wallet(addr) {
  return (db.wallets[addr] ||= { fights: 0, wins: 0, kos: 0, xp: 0, first: Date.now(), last: 0, days: [], today: '', todayFights: 0 });
}
const daily = (d) => (db.daily[d] ||= { fights: 0 });

function dropSession(token) { delete db.sessions[token]; delete db.sessionExp[token]; dirty = true; }
function openSession(token, addr, now = Date.now()) {
  for (const [t, exp] of Object.entries(db.sessionExp)) if (exp <= now) dropSession(t);
  db.sessions[token] = addr; db.sessionExp[token] = now + SESSION_MS;
  dirty = true;
}
/** The wallet a session token belongs to, or null when the token is unknown or expired. */
function sessionAddr(token) {
  token = String(token || '');
  if (!Object.hasOwn(db.sessions, token)) return null; // own keys only: "constructor" is not a session
  if (!(db.sessionExp[token] > Date.now())) { dropSession(token); return null; }
  return db.sessions[token];
}

/** Opts a wallet in. A brand-new wallet can name the tester who referred it; the referrer is paid
 *  once the new wallet logs its first fight, so empty sign-ups earn the referrer nothing. */
function join(addr, ref) {
  const fresh = !db.wallets[addr], w = wallet(addr);
  ref = String(ref || '').toLowerCase();
  if (fresh && isAddr(ref) && ref !== addr && db.wallets[ref] && db.wallets[ref].ref !== addr) { w.ref = ref; w.refPaid = false; w.bonusPts = (w.bonusPts || 0) + REF_PTS.referred; }
  dirty = true;
  return w;
}

/** Logs one finished points fight. Returns the XP gained, or null when the daily cap is hit. */
function logFight(addr, outcome, ko, now = Date.now(), stake = 0, won = 0) {
  const w = wallet(addr), d = day(now);
  if (w.today !== d) { w.today = d; w.todayFights = 0; if (!w.days.includes(d)) w.days.push(d); }
  if (w.todayFights >= DAILY_FIGHTS) return null;
  w.todayFights++; w.fights++; w.last = now; daily(d).fights++;
  let gain = XP.fight;
  if (outcome === 'win') { w.wins++; gain += XP.win; if (ko) { w.kos++; gain += XP.ko; } }
  w.xp += gain;
  // Solo fights are practice (David, Dec 13 2026): their stake and payout come from the browser, so they no longer
  // count toward the airdrop. Points volume comes only from points bets on real fights (points.js).
  if (w.ref && !w.refPaid) {
    w.refPaid = true;
    const r = db.wallets[w.ref];
    if (r) {
      if (r.refDay !== d) { r.refDay = d; r.refToday = 0; }
      r.refs = (r.refs || 0) + 1;
      if (r.refToday < REFS_PER_DAY) { r.refToday++; r.bonusPts = (r.bonusPts || 0) + REF_PTS.referrer; }
    }
  }
  dirty = true;
  return gain;
}

/** Opted-in testers only: totals and a per-day table (UTC), newest first. */
function report() {
  const ws = Object.values(db.wallets), rows = {};
  const row = (d) => (rows[d] ||= { day: d, newTesters: 0, activeTesters: 0, fights: 0 });
  for (const w of ws) {
    row(day(w.first)).newTesters++;
    for (const d of w.days || []) row(d).activeTesters++;
  }
  for (const [d, v] of Object.entries(db.daily)) row(d).fights = v.fights;
  return {
    note: 'Opted-in testers only (wallets that pressed JOIN). Days are UTC. Fights per day are counted from Dec 4 2026.',
    totals: {
      testers: ws.length,
      playedAFight: ws.filter((w) => w.fights > 0).length,
      fights: ws.reduce((n, w) => n + w.fights, 0),
      referred: ws.filter((w) => w.ref).length,
      referralsPaid: ws.reduce((n, w) => n + (w.refs || 0), 0),
    },
    days: Object.values(rows).sort((a, b) => (a.day < b.day ? 1 : -1)),
  };
}

// Plain wallets sign with their key (ecrecover). Smart wallets such as Base Account sign with
// ERC-1271 or, before their first transaction, ERC-6492, which needs a read on Base to check.
let client = null;
async function verify(msg, sig, claimed) {
  try { const a = require('ethers').verifyMessage(msg, sig).toLowerCase(); if (a === claimed) return a; } catch (e) { /* not a plain key signature */ }
  if (!isAddr(claimed)) return null;
  try {
    const { createPublicClient, http } = require('viem');
    const { base } = require('viem/chains');
    client ||= createPublicClient({ chain: base, transport: http(process.env.BASE_RPC || 'https://mainnet.base.org', { timeout: 8000 }) });
    return (await client.verifyMessage({ address: claimed, message: msg, signature: sig })) ? claimed : null;
  } catch (e) { console.log('[testers] smart wallet check failed:', e.shortMessage || e.message); return null; }
}

async function body(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 4096) throw new Error('too large'); }
  return s ? JSON.parse(s) : {};
}

/** USDC that counts toward the airdrop: only fights settled with a winner and bets on both sides (leaderboard.js). */
function usdcOf(addr) {
  try { const s = require('./leaderboard').airdropUsdc(addr); return { wagered: s.wagered, won: s.collected, fights: s.fights }; } catch (e) { return { wagered: 0, won: 0, fights: 0 }; }
}
function ptsOf(addr) {
  try { return require('./points').volume(addr); } catch (e) { return { wagered: 0, won: 0 }; }
}
/** Airdrop score for a joined wallet: points volume on real fights (server ledger, capped at MAX_PTS) plus counted USDC
 *  volume at USDC_RATE. */
function airdrop(addr) {
  const u = usdcOf(addr), p = db.wallets[addr] ? ptsOf(addr) : { wagered: 0, won: 0 };
  const ptsWagered = p.wagered, ptsWon = p.won;
  const pts = MAX_PTS > 0 ? Math.min(ptsWagered + ptsWon, MAX_PTS) : ptsWagered + ptsWon;
  const usdcWagered = +u.wagered.toFixed(2), usdcWon = +u.won.toFixed(2);
  return { score: Math.round(pts + (u.wagered + u.won) * USDC_RATE), ptsWagered, ptsWon, ptsCounted: pts, ptsCap: MAX_PTS, usdcWagered, usdcWon, usdcFights: u.fights };
}

function publicStats(addr) {
  const w = db.wallets[addr];
  // pts: the wallet's server-held points balance for real fights (points.js), null when it hasn't joined.
  let pts = null;
  if (w) { try { pts = require('./points').view(addr).bal; } catch (e) { /* ledger unavailable */ } }
  return w ? { addr, pts, xp: w.xp, fights: w.fights, wins: w.wins, kos: w.kos, days: w.days.length, refs: w.refs || 0, bonusPts: w.bonusPts || 0, airdrop: airdrop(addr) } : { addr, pts, xp: 0, fights: 0, wins: 0, kos: 0, days: 0, refs: 0, bonusPts: 0, airdrop: airdrop(addr) };
}

/** Handles /api/tester/*. Returns true when it answered. */
async function handle(req, res, url, json) {
  if (!url.pathname.startsWith('/api/tester/')) return false;
  const ip = require('./clientip').clientIp(req);
  if (limited(ip)) return json(res, 429, { error: 'slow down' }), true;
  const op = url.pathname.slice('/api/tester/'.length);
  try {
    if (op === 'nonce') {
      const n = crypto.randomBytes(12).toString('hex');
      nonces.set(n, Date.now() + 10 * 60000);
      for (const [k, t] of nonces) if (t < Date.now()) nonces.delete(k);
      return json(res, 200, { nonce: n, message: message(n) }), true;
    }
    if (op === 'me') {
      const a = (url.searchParams.get('addr') || '').toLowerCase();
      return json(res, 200, isAddr(a) ? publicStats(a) : { error: 'bad address' }), true;
    }
    if (op === 'board') {
      const rows = Object.entries(db.wallets).map(([a]) => publicStats(a)).sort((x, y) => y.airdrop.score - x.airdrop.score).slice(0, 10);
      return json(res, 200, { rows, testers: Object.keys(db.wallets).length, usdcRate: USDC_RATE, scoring: `airdrop score = points wagered + points won on real fights${MAX_PTS > 0 ? ` (capped at ${MAX_PTS})` : ''} + (USDC wagered + USDC won) x ${USDC_RATE}, counting only USDC fights settled with a winner and bets on both sides` }), true;
    }
    if (op === 'export.csv') {
      const key = process.env.ADMIN_TOKEN;
      if (!key || url.searchParams.get('key') !== key) return json(res, 403, { error: 'forbidden' }), true;
      const lb = require('./leaderboard').stats();
      const addrs = new Set([...Object.keys(db.wallets), ...lb.keys()]);
      const rows = ['wallet,airdrop_score,pts_wagered,pts_won,pts_counted,usdc_wagered_counted,usdc_won_counted,usdc_fights_counted,xp,points_fights,points_wins,kos,active_days,referrals,referred_by,bonus_pts,usdc_wagered_all,usdc_bets_all,first_seen'];
      for (const a of addrs) {
        const w = db.wallets[a] || {}, s = lb.get(a) || {};
        const ad = airdrop(a);
        rows.push([a, db.wallets[a] ? ad.score : '', ad.ptsWagered, ad.ptsWon, ad.ptsCounted, ad.usdcWagered.toFixed(2), ad.usdcWon.toFixed(2), ad.usdcFights, w.xp || 0, w.fights || 0, w.wins || 0, w.kos || 0, (w.days || []).length, w.refs || 0, w.ref || '', w.bonusPts || 0, (s.wagered || 0).toFixed(2), s.bets || 0, w.first ? new Date(w.first).toISOString() : ''].join(','));
      }
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="ticker-kombat-testers.csv"', 'Cache-Control': 'no-store' });
      res.end(rows.join('\n') + '\n');
      return true;
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' }), true;
    const b = await body(req);
    if (op === 'session') {
      const exp = nonces.get(b.nonce);
      if (!exp || exp < Date.now()) return json(res, 400, { error: 'nonce expired, try again' }), true;
      nonces.delete(b.nonce);
      const addr = await verify(message(b.nonce), String(b.sig || ''), String(b.addr || '').toLowerCase());
      if (!addr || addr !== String(b.addr || '').toLowerCase()) return json(res, 401, { error: 'signature does not match' }), true;
      const token = crypto.randomBytes(24).toString('hex');
      openSession(token, addr); join(addr, b.ref);
      return json(res, 200, { token, ...publicStats(addr) }), true;
    }
    const addr = sessionAddr(b.token);
    if (!addr) return json(res, 401, { error: 'sign in again' }), true;
    if (op === 'start') {
      const fid = crypto.randomBytes(8).toString('hex');
      tickets.set(addr, { fid, at: Date.now() });
      return json(res, 200, { fid }), true;
    }
    if (op === 'end') {
      const t = tickets.get(addr);
      if (!t || t.fid !== b.fid) return json(res, 409, { error: 'no open fight' }), true;
      tickets.delete(addr);
      const dt = Date.now() - t.at;
      if (dt < MIN_FIGHT_MS || dt > MAX_FIGHT_MS) return json(res, 422, { error: 'fight not counted', ...publicStats(addr) }), true;
      const gain = logFight(addr, b.outcome, !!b.ko, Date.now(), b.stake, b.won);
      if (gain == null) return json(res, 200, { capped: true, ...publicStats(addr) }), true;
      return json(res, 200, { gain, ...publicStats(addr) }), true;
    }
    return json(res, 404, { error: 'not found' }), true;
  } catch (e) {
    return json(res, 400, { error: String(e.message || e) }), true;
  }
}

const walletOf = (addr) => db.wallets[String(addr || '').toLowerCase()] || null;

module.exports = { handle, flush, report, join, logFight, publicStats, walletOf, sessionAddr };
