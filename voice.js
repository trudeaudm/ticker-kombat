// Ring announcer voice: renders the announcer's lines with ElevenLabs text-to-speech and caches every clip.
//
// The site's announcer (web/index.html) builds its lines from templates: ring names, nicknames, hometowns, round
// numbers, prices. Each beat of a line is fetched from GET /api/voice?s=<text>&v=<pace>, rendered once by
// ElevenLabs, then kept on disk (DATA_DIR/voice, Render's persistent disk) and in memory, so a line costs
// characters only the first time anyone hears it. New fighters and new lines need no change here.
//
// The API key stays on the server. So the endpoint can't be used as a free text-to-speech proxy:
//  - text must be short and use only words the site itself can say: words in web/index.html and web/fighters.js
//    (every template, name, nickname and move lives there), the live roster's names, and numbers;
//  - uncached renders are rate limited per IP and capped per day in characters (VOICE_DAILY_CHARS).
// Anything refused gets an error, and the browser falls back to its own speech for that beat.
//
// Env: ELEVENLABS_API_KEY (unset = off, the site uses browser speech), ELEVENLABS_VOICE_ID, ELEVENLABS_MODEL,
// VOICE_DAILY_CHARS.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY = () => process.env.ELEVENLABS_API_KEY || '';
// ELEVENLABS_VOICE_ID: one voice id, or several separated by commas (each may carry a label, "Name:id"); with
// several, the site rotates announcers fight by fight. Each voice renders and caches its own clips.
const VOICES = () => {
  const L = String(process.env.ELEVENLABS_VOICE_ID || '').split(',').map((x) => x.trim().split(':').pop().trim()).filter((x) => /^[A-Za-z0-9]{8,40}$/.test(x));
  return L.length ? L : ['pNInz6obpgDQGcFmaJgB']; // "Adam", a deep premade voice; set your own
};
const VOICE = (a = 0) => { const L = VOICES(); return L[((Math.floor(+a) || 0) % L.length + L.length) % L.length]; };
const MODEL = () => process.env.ELEVENLABS_MODEL || 'eleven_v4_turbo';
const DAILY = () => +process.env.VOICE_DAILY_CHARS || 20000;
const DIR = path.join(process.env.DATA_DIR || path.join(__dirname, '.data'), 'voice');
const MAX_LEN = 140;
// pace buckets: the announcer's slow, drawn-out calls (names, "Round three!"), its normal hype, and quick callouts
const PACE = [
  { speed: 0.85, stability: 0.3, style: 0.6 },
  { speed: 0.95, stability: 0.35, style: 0.5 },
  { speed: 1.05, stability: 0.4, style: 0.4 },
];

const mem = new Map(); // key -> Buffer (small LRU)
const pending = new Map(); // key -> Promise<Buffer>
const MEM_MAX = 400;
const stats = { hits: 0, disk: 0, rendered: 0, refused: 0, failed: 0, chars: 0, day: '', lastErr: null };
const perIp = new Map(); // ip -> [timestamps of uncached renders]

const enabled = () => !!KEY();
const norm = (s) => String(s || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
const words = (s) => s.toLowerCase().split(/[^a-z0-9'.]+/).map((w) => w.replace(/^[.']+|[.']+$/g, '')).filter(Boolean);
const NUM = /^\d{1,6}(\.\d{1,2})?$/;

let vocab = null, vocabAt = 0;
function siteWords() {
  if (vocab && Date.now() - vocabAt < 10 * 60 * 1000) return vocab;
  const v = new Set();
  for (const f of ['index.html', 'fighters.js']) { /* fighters.js holds every character's nickname and move names */
    try {
      const html = fs.readFileSync(path.join(__dirname, 'web', f), 'utf8');
      for (const w of html.toLowerCase().match(/[a-z][a-z']*/g) || []) v.add(w.replace(/'+$/, ''));
    } catch (e) {}
  }
  vocab = v; vocabAt = Date.now();
  return v;
}
let rosterWords = new Set();
/** words from the live roster's names (tokens the site didn't know when it was written) */
function setRoster(stocks) {
  const v = new Set();
  for (const s of stocks || []) for (const w of words(`${s.t || ''} ${s.name || ''}`)) v.add(w);
  if (v.size) rosterWords = v;
}

/** why a line is refused, or null when the announcer could have said it */
function refuse(s) {
  if (!s) return 'empty';
  if (s.length > MAX_LEN) return 'too long';
  if (!/^[A-Za-z0-9 ,.!?'&-]+$/.test(s)) return 'characters';
  const site = siteWords();
  for (const w of words(s)) if (!NUM.test(w) && !site.has(w) && !rosterWords.has(w)) return 'unknown word: ' + w;
  return null;
}

const keyOf = (s, v, a = 0) => crypto.createHash('sha1').update([MODEL(), VOICE(a), v, s].join('|')).digest('hex');
function remember(k, buf) {
  mem.delete(k); mem.set(k, buf);
  if (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
}
function readDisk(k) {
  try { return fs.readFileSync(path.join(DIR, k + '.mp3')); } catch (e) { return null; }
}
function writeDisk(k, buf) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(path.join(DIR, k + '.mp3'), buf); } catch (e) {}
}
// A voice ElevenLabs refuses (not in My Voices, needs a higher plan, deleted) is benched for a while and its fights
// use another voice, so one bad id never silences the announcer. /api/voice/status lists each voice's last error.
const bench = new Map(); // voice id -> { until, err }
const BENCH_MS = 10 * 60 * 1000;
function voiceFor(a) {
  const L = VOICES(), now = Date.now();
  for (let i = 0; i < L.length; i++) {
    const id = L[(a + i) % L.length], b = bench.get(id);
    if (!b || b.until < now) return id;
  }
  return L[a % L.length]; // all benched: keep trying the fight's own voice
}
function refund(ip, chars) {
  stats.chars = Math.max(0, stats.chars - chars);
  const L = perIp.get(ip); if (L && L.length) L.pop();
}
function budget(ip, chars) {
  const day = new Date().toISOString().slice(0, 10);
  if (stats.day !== day) { stats.day = day; stats.chars = 0; }
  if (stats.chars + chars > DAILY()) return 'daily voice budget used';
  const now = Date.now(), L = (perIp.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (L.length >= 120) return 'slow down';
  L.push(now); perIp.set(ip, L);
  if (perIp.size > 5000) perIp.clear();
  stats.chars += chars;
  return null;
}

async function render(s, v, id) {
  const p = PACE[v];
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(id)}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': KEY(), 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text: s, model_id: MODEL(),
      // v4 models take only stability and similarity; older ones also take style, speed and speaker boost
      voice_settings: /^eleven_v4/.test(MODEL()) ? { stability: p.stability, similarity_boost: 0.8 }
        : { stability: p.stability, similarity_boost: 0.8, style: p.style, use_speaker_boost: true, speed: p.speed } }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) {
    const e = new Error('elevenlabs HTTP ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 300));
    e.status = r.status;
    throw e;
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 200) throw new Error('elevenlabs: empty audio');
  return buf;
}

/** the clip for a line, from memory, disk or ElevenLabs: { buf } or { code, error } */
async function clip(text, pace, ip, roster, announcer = 0, retry = true) {
  if (!enabled()) return { code: 404, error: 'voice off' };
  const s = norm(text), v = Math.max(0, Math.min(PACE.length - 1, Math.round(+pace) || 0));
  let why = refuse(s);
  if (why && /^unknown word/.test(why) && roster) { // a fighter newer than the page: learn the roster's names and look again
    try { setRoster(await Promise.race([roster(), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 8000))])); } catch (e) {}
    why = refuse(s);
  }
  if (why) { stats.refused++; stats.lastRefused = why + ': ' + s.slice(0, 60); return { code: 400, error: why }; }
  const a = Math.max(0, Math.floor(+announcer) || 0) % VOICES().length, id = voiceFor(a);
  const k = crypto.createHash('sha1').update([MODEL(), id, v, s].join('|')).digest('hex');
  let buf = mem.get(k);
  if (buf) { stats.hits++; remember(k, buf); return { buf }; }
  if ((buf = readDisk(k))) { stats.disk++; remember(k, buf); return { buf }; }
  if (!pending.has(k)) {
    const over = budget(ip, s.length);
    if (over) { stats.refused++; stats.lastRefused = over; return { code: 429, error: over }; }
    pending.set(k, render(s, v, id).then(
      (b) => { stats.rendered++; bench.delete(id); remember(k, b); writeDisk(k, b); pending.delete(k); return b; },
      (e) => {
        stats.failed++; stats.lastErr = String(e.message || e); pending.delete(k);
        refund(ip, s.length); // nothing was spoken: don't count it against the day
        if (e.status >= 400 && e.status < 500 && e.status !== 429) bench.set(id, { until: Date.now() + BENCH_MS, err: stats.lastErr, at: new Date().toISOString() });
        throw e;
      },
    ));
  }
  try { return { buf: await pending.get(k) }; } catch (e) {
    if (retry && voiceFor(a) !== id) return clip(text, pace, ip, roster, announcer, false); // that voice was just benched: try another now
    return { code: 502, error: 'render failed' };
  }
}

async function handle(req, res, url, json, { roster } = {}) {
  if (url.pathname === '/api/voice/status') {
    let files = 0;
    try { files = fs.readdirSync(DIR).length; } catch (e) {}
    const now = Date.now();
    return json(res, 200, { on: enabled(), model: MODEL(), voice: VOICE(), voices: VOICES().length,
      voiceList: VOICES().map((id) => { const b = bench.get(id); return { id, ok: !b || b.until < now, ...(b ? { err: b.err, at: b.at } : {}) }; }),
      dailyChars: DAILY(), cachedClips: files, ...stats, lastRefused: stats.lastRefused || null });
  }
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const out = await clip(url.searchParams.get('s'), url.searchParams.get('v'), ip, roster, url.searchParams.get('a'));
  if (!out.buf) return json(res, out.code, { error: out.error });
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': out.buf.length, 'Cache-Control': 'public, max-age=31536000, immutable' });
  res.end(out.buf);
}

module.exports = { handle, enabled, refuse, setRoster, norm, clip, _test: { keyOf, budget, stats } };
