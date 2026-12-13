// Points ledger (David, Dec 13 2026): the server keeps every signed-in wallet's points balance and settles points bets
// from the real onchain fights, so no browser decides who won.
//
// - A wallet must JOIN (sign) first (testers.js session token). It starts with START_PTS, plus any referral bonus.
// - A points bet backs one side of a live KombatRounds card fight while its betting window is open (read from the
//   contract). One side per fight, BET_MIN..BET_MAX points per wallet per fight.
// - The contract's resultOf(id) settles it: a win returns the stake plus 40% (David: fixed rate), a loss returns
//   nothing, a refunded fight (3) returns the stake and removes it from the wallet's volume.
// - Airdrop points volume = points wagered + points returned on wins (testers.js caps it at AIRDROP_MAX_PTS).
const fs = require('fs');
const path = require('path');

const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'points.json');
const START_PTS = 1000;
const WIN_RATE = 1.4; // David, Dec 13 2026: a winning points bet returns the wager plus 40%
const BET_MIN = 10, BET_MAX = 500;
const RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const SEL = { status: '0x42d21ef7', resultOf: '0x71bfabca' };

let db = { wallets: {}, fights: {} };
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* first run */ }
db.wallets ||= {}; db.fights ||= {};

let dirty = false;
function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(db));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[points] save failed:', e.message); dirty = true; }
}
setInterval(flush, 5000).unref();

const testers = () => require('./testers');
const rounds = () => require('./contracts').contracts().rounds.live;
const pad = (n) => BigInt(n).toString(16).padStart(64, '0');

let rid = 0;
let call = async (to, data) => {
  require('./rpcstats').note(RPC, 'points', 'eth_call', 1);
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method: 'eth_call', params: [{ to, data }, 'latest'] }), signal: AbortSignal.timeout(10000) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
};
const words = (hex) => (String(hex || '').slice(2).match(/.{64}/g) || []).map((w) => BigInt('0x' + w));

/** A joined wallet's ledger row, created with the starting balance; referral bonuses are added as they arrive. */
function account(addr) {
  const a = (db.wallets[addr] ||= { bal: START_PTS, wagered: 0, won: 0, bets: 0, wins: 0, bonusIn: 0, first: Date.now() });
  const bonus = Number((testers().walletOf(addr) || {}).bonusPts) || 0;
  if (bonus > a.bonusIn) { a.bal += bonus - a.bonusIn; a.bonusIn = bonus; dirty = true; }
  return a;
}

function view(addr) {
  const joined = !!testers().walletOf(addr);
  if (!joined) return { addr, joined: false, bal: 0, wagered: 0, won: 0, open: [] };
  const a = account(addr), open = [];
  for (const [k, f] of Object.entries(db.fights)) {
    const b = f.bets[addr];
    if (b && !f.result) open.push({ fight: k, card: f.card, id: f.id, side: b.side, amt: b.amt, pays: Math.round(b.amt * WIN_RATE) });
  }
  return { addr, joined: true, bal: a.bal, wagered: a.wagered, won: a.won, bets: a.bets, wins: a.wins, winRate: WIN_RATE, open };
}

/** Airdrop volume for testers.js. */
function volume(addr) {
  const a = db.wallets[addr];
  return a ? { wagered: a.wagered, won: a.won } : { wagered: 0, won: 0 };
}

/** Places a points bet on the live card fight. Throws a player-facing message on refusal. */
async function bet(addr, card, side, amt) {
  if (!testers().walletOf(addr)) throw new Error('join with your wallet first');
  card = Number(card); side = Number(side); amt = Math.floor(Number(amt));
  if (!Number.isInteger(card) || card < 0 || card > 1e6 || (side !== 0 && side !== 1)) throw new Error('bad fight');
  if (!(amt >= BET_MIN && amt <= BET_MAX)) throw new Error(`stake ${BET_MIN} to ${BET_MAX} points`);
  const c = rounds();
  const w = words(await call(c, SEL.status + pad(card)));
  if (w.length < 3) throw new Error('fight not found');
  const id = w[0], bell = Number(w[1]);
  if (w[2] !== 1n) throw new Error('wagers are closed for this fight');
  const k = c + ':' + id.toString();
  const a = account(addr);
  const f = (db.fights[k] ||= { c, card, id: id.toString(), bell, bets: {}, result: 0 });
  if (f.result) throw new Error('wagers are closed for this fight');
  const mine = f.bets[addr];
  if (mine && mine.side !== side) throw new Error('you already backed the other side of this fight');
  if ((mine ? mine.amt : 0) + amt > BET_MAX) throw new Error(`at most ${BET_MAX} points per fight`);
  if (a.bal < amt) throw new Error(`you have ${a.bal} points`);
  a.bal -= amt; a.wagered += amt;
  if (mine) mine.amt += amt; else { f.bets[addr] = { side, amt, at: Date.now() }; a.bets++; }
  dirty = true;
  return { ...view(addr), placed: { fight: k, card, id: f.id, side, amt: f.bets[addr].amt } };
}

/** Pays out every points fight the contract has decided. Runs every 30s; reads only fights with points on them. */
const listeners = new Set();
/** Subscribe to settled points bets: fn({ fight, card, id, result, addr, side, amt, paid }). Errors in fn are ignored. */
function onSettled(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let settling = false;
async function settle(now = Date.now() / 1000) {
  if (settling) return;
  settling = true;
  try {
    for (const [k, f] of Object.entries(db.fights)) {
      if (f.result) continue;
      if (f.bell && now < f.bell + 60) continue; // nothing to read before the first round is over
      let res;
      try { res = Number(words(await call(f.c, SEL.resultOf + pad(f.id)))[0] || 0n); } catch (e) { continue; }
      if (!res) continue;
      f.result = res; f.settledAt = Date.now();
      for (const [addr, b] of Object.entries(f.bets)) {
        const a = db.wallets[addr];
        if (!a) continue;
        if (res === 3) { a.bal += b.amt; a.wagered -= b.amt; b.paid = b.amt; } // refund: stake back, no volume
        else if (res - 1 === b.side) { const p = Math.round(b.amt * WIN_RATE); a.bal += p; a.won += p; a.wins++; b.paid = p; }
        else b.paid = 0;
        for (const fn of listeners) { try { fn({ fight: k, card: f.card, id: f.id, result: res, addr, side: b.side, amt: b.amt, paid: b.paid }); } catch (e) { /* a listener never blocks payouts */ } }
      }
      dirty = true;
    }
    // Keep a week of settled fights for history; older ones only matter as totals, which the wallets already hold.
    const old = Date.now() - 7 * 86400 * 1000;
    for (const [k, f] of Object.entries(db.fights)) if (f.result && f.settledAt < old) { delete db.fights[k]; dirty = true; }
  } finally { settling = false; }
}
let timer = null;
function start() { if (!timer) { timer = setInterval(() => settle().catch(() => {}), 30000); timer.unref(); } }

async function body(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 2048) throw new Error('too large'); }
  return s ? JSON.parse(s) : {};
}

/** Handles /api/points/*. Returns true when it answered. */
async function handle(req, res, url, json) {
  if (!url.pathname.startsWith('/api/points/')) return false;
  const op = url.pathname.slice('/api/points/'.length);
  try {
    if (op === 'me') {
      const a = (url.searchParams.get('addr') || '').toLowerCase();
      return json(res, 200, /^0x[0-9a-f]{40}$/.test(a) ? view(a) : { error: 'bad address' }), true;
    }
    if (op === 'bet') {
      if (req.method !== 'POST') return json(res, 405, { error: 'POST only' }), true;
      const b = await body(req);
      const addr = testers().sessionAddr(b.token);
      if (!addr) return json(res, 401, { error: 'sign in again' }), true;
      try { return json(res, 200, await bet(addr, b.card, b.side, b.amt)), true; } catch (e) { return json(res, 400, { error: String(e.message || e), ...view(addr) }), true; }
    }
    return json(res, 404, { error: 'not found' }), true;
  } catch (e) {
    return json(res, 400, { error: String(e.message || e) }), true;
  }
}

module.exports = { handle, flush, start, settle, bet, view, volume, onSettled, WIN_RATE, _setCall: (fn) => { call = fn; }, _db: () => db };
