// Anonymous play counts: how many people open the site and play free points fights.
// Counts only. No wallets, no IPs, no fight contents are stored (points fights are deliberately
// not saved for replays). Each browser keeps a random id in localStorage; the server keeps a
// short hash of it per day so it can count unique visitors and players.
// Data lives in DATA_DIR (the Render persistent disk) as plays.json. Read it at GET /api/plays.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'plays.json');
const MAX_IDS_PER_DAY = 50000;
const EVENTS = new Set(['visit', 'start', 'end']);

let db = { since: Date.now(), days: {} };
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* first run */ }
db.days ||= {}; db.since ||= Date.now();

let dirty = false;
function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(db));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[plays] save failed:', e.message); dirty = true; }
}
setInterval(flush, 10000).unref();
process.on('exit', flush);

const hits = new Map(); // ip -> [timestamps]
function limited(ip, n = 30) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(k);
  return arr.length > n;
}

const tag = (id) => crypto.createHash('sha256').update('tk-plays:' + id).digest('hex').slice(0, 12);
const dayOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

function bucket(d) {
  return (db.days[d] ||= { visits: 0, started: 0, finished: 0, visitors: [], players: [] });
}

/** Records one event. Returns false when it was ignored. */
function record(event, id, now = Date.now()) {
  if (!EVENTS.has(event) || !/^[a-z0-9]{8,40}$/i.test(String(id || ''))) return false;
  const b = bucket(dayOf(now)), h = tag(id);
  const add = (list) => { if (list.length < MAX_IDS_PER_DAY && !list.includes(h)) list.push(h); };
  if (event === 'visit') { b.visits++; add(b.visitors); }
  if (event === 'start') { b.started++; add(b.visitors); add(b.players); }
  if (event === 'end') { b.finished++; add(b.visitors); add(b.players); }
  dirty = true;
  return true;
}

/** Totals and a per-day table, newest day first. */
function report() {
  const days = Object.keys(db.days).sort().reverse();
  const allVisitors = new Set(), allPlayers = new Set();
  let visits = 0, started = 0, finished = 0;
  const rows = days.map((d) => {
    const b = db.days[d];
    b.visitors.forEach((h) => allVisitors.add(h)); b.players.forEach((h) => allPlayers.add(h));
    visits += b.visits; started += b.started; finished += b.finished;
    return { day: d, visitors: b.visitors.length, players: b.players.length, fightsStarted: b.started, fightsFinished: b.finished, visits: b.visits };
  });
  let joinedTesters = null;
  try { joinedTesters = require('./testers').count(); } catch (e) { /* optional */ }
  return {
    countingSince: new Date(db.since).toISOString(),
    note: 'Anonymous counts per browser (UTC days). players = browsers that started at least one free points fight.',
    totals: { visitors: allVisitors.size, players: allPlayers.size, fightsStarted: started, fightsFinished: finished, visits, joinedTesters },
    days: rows,
  };
}

/** Handles /api/plays (GET report) and /api/plays/hit (POST event). */
async function handle(req, res, url, json) {
  if (url.pathname === '/api/plays' && req.method === 'GET') return json(res, 200, report());
  if (url.pathname !== '/api/plays/hit') return json(res, 404, { error: 'not found' });
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (limited(ip)) return json(res, 429, { error: 'slow down' });
  try {
    let s = '';
    for await (const c of req) { s += c; if (s.length > 512) throw new Error('too large'); }
    const b = s ? JSON.parse(s) : {};
    return json(res, 200, { ok: record(String(b.e || ''), String(b.id || '')) });
  } catch (e) {
    return json(res, 400, { error: 'bad request' });
  }
}

module.exports = { handle, record, report, flush };
