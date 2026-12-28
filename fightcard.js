// Share images: the two fighters in the ring with the matchup, the score or result and the pot.
//
//   GET /og/fight/<tag>/<card>/<fight>.png   1200x630 still (link previews on X, Discord, Telegram, Farcaster)
//   GET /og/fight/<tag>/<card>/<fight>.gif   600x400 animated: they trade punches, or the winner dances (Farcaster
//                                            embeds, and attached to shares from phones so X/Telegram posts animate)
//   GET /og/vs/<A>/<B>.png|.gif?w=a|b&ko=1&s=2-1   a points fight brag (tickers and numbers only, no free text)
//
// The robots are the arena's own art: script/render-fighters.js draws each themed fighter with web/index.html's
// drawing code into assets/fighters/<TICKER>.webp. A stock without a sheet uses GENERIC with its ticker as a name tag.
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'assets', 'fighters');
let lib = null, index = null;
const sheets = new Map(); // fine to keep: these live only as long as one drawing process (see draw below)
function canvasLib() {
  if (lib) return lib;
  lib = require('@napi-rs/canvas');
  const F = path.join(__dirname, 'assets', 'fonts');
  lib.GlobalFonts.registerFromPath(path.join(F, 'Bungee-Regular.ttf'), 'Bungee');
  lib.GlobalFonts.registerFromPath(path.join(F, 'PressStart2P-Regular.ttf'), 'Press Start 2P');
  return lib;
}
function manifest() { return index || (index = JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8'))); }
async function sheet(t) {
  const key = manifest().fighters[t] ? t : 'GENERIC';
  if (!sheets.has(key)) sheets.set(key, canvasLib().loadImage(fs.readFileSync(path.join(DIR, key + '.webp'))));
  return { key, img: await sheets.get(key), meta: manifest().fighters[key] };
}
const colorOf = (t) => (manifest().fighters[t] || manifest().fighters.GENERIC || {}).c || '#ffd60a';

// ---------------------------------------------------------------- the ring (web/index.html drawBG, without the price lines)
const CROWD = [];
{ let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let r = 0; r < 3; r++) for (let i = 0; i < 34; i++) CROWD.push({ x: i * 29 + (r % 2) * 14 - 10, r, ph: rnd() * 6, c: ['#0b2fb3', '#0a2799', '#07207f'][r] }); }
function rr(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function ring(g, t) {
  const VW = 960, VH = 540;
  const gr = g.createLinearGradient(0, 0, 0, VH); gr.addColorStop(0, '#000d33'); gr.addColorStop(0.55, '#0036d9'); gr.addColorStop(1, '#0047ff');
  g.fillStyle = gr; g.fillRect(0, 0, VW, VH);
  g.globalAlpha = 0.1; g.fillStyle = '#fff';
  for (const [x, s] of [[250, 1], [710, -1]]) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x + s * 40 + Math.sin(t / 900) * 30, 380); g.lineTo(x - s * 120 + Math.sin(t / 900) * 30, 380); g.fill(); }
  g.globalAlpha = 1;
  for (const p of CROWD) { const by = VH - 120 + p.r * 24, bob = Math.abs(Math.sin(t / 200 + p.ph)) * 8;
    g.fillStyle = p.c; g.beginPath(); g.arc(p.x, by - bob, 11, 0, 7); g.fill(); rr(g, p.x - 15, by + 6 - bob, 30, 40, 10); g.fill(); }
  g.fillStyle = '#e9eeff'; g.beginPath(); g.moveTo(70, 410); g.lineTo(VW - 70, 410); g.lineTo(VW - 10, 470); g.lineTo(10, 470); g.fill();
  g.fillStyle = '#c8d3ff'; g.fillRect(10, 470, VW - 20, 8);
  g.fillStyle = '#00113d'; g.fillRect(0, 478, VW, 62);
  for (const x of [70, VW - 70]) { g.fillStyle = '#ffd60a'; rr(g, x - 7, 250, 14, 165, 4); g.fill(); }
  for (let i = 0; i < 3; i++) { g.strokeStyle = ['#ff3b5c', '#fff', '#00e58f'][i]; g.lineWidth = 4; g.beginPath(); g.moveTo(70, 272 + i * 40); g.quadraticCurveTo(VW / 2, 280 + i * 40, VW - 70, 272 + i * 40); g.stroke(); }
}

// ---------------------------------------------------------------- what to show
/**
 * spec: { A, B, kind: 'fight' | 'win' | 'void', winner: 0|1, ko, top: small line under the matchup, bottom: the big status line }
 * Returns the poses for frame i (or the still) as [poseA, poseB, attacker first?].
 */
function plan(spec, still) {
  const P = (n) => manifest().poses.indexOf(n);
  if (spec.kind === 'win') {
    const w = spec.winner, l = 1 - w, lose = spec.ko ? 'ko' : null;
    const seq = still ? ['dance2'] : ['dance0', 'dance1', 'dance2', 'dance3', 'dance4', 'dance5'];
    return seq.map((d, i) => { const x = []; x[w] = P(d); x[l] = P(lose || ['idle0', 'idle1', 'idle2', 'idle3'][i % 4]); return { poses: x, front: w, ms: 150 }; });
  }
  if (spec.kind === 'void') return (still ? [0] : [0, 1, 2, 3]).map((i) => ({ poses: [P('idle' + i), P('idle' + ((i + 2) % 4))], front: 0, ms: 160 }));
  if (still) return [{ poses: [P('punch1'), P('hit')], front: 0, ms: 0 }];
  const F = [];
  const idle = (k, ms = 130) => F.push({ poses: [P('idle' + (k % 4)), P('idle' + ((k + 2) % 4))], front: 0, ms });
  idle(0); idle(1);
  for (const [p, h] of [['punch0', 'idle0'], ['punch1', 'hit'], ['punch2', 'hit']]) F.push({ poses: [P(p), P(h)], front: 0, ms: 90 });
  idle(2); idle(3); idle(0);
  for (const [p, h] of [['punch0', 'idle2'], ['punch1', 'hit'], ['punch2', 'hit']]) F.push({ poses: [P(h), P(p)], front: 1, ms: 90 });
  idle(1); idle(2);
  return F;
}

function fit(g, text, font, size, maxW) { let s = size; g.font = `${s}px ${font}`; while (s > 8 && g.measureText(text).width > maxW) { s--; g.font = `${s}px ${font}`; } return s; }

async function drawFrame(g, W, H, spec, fr, t) {
  const k = W / 960, ay = H - 540 * k; // the arena fills the width, sitting on the bottom edge
  g.save(); g.fillStyle = '#00113d'; g.fillRect(0, 0, W, H);
  g.translate(0, ay); g.scale(k, k); ring(g, t); g.restore();
  const sides = await Promise.all([sheet(spec.A), sheet(spec.B)]);
  const order = fr.front === 0 ? [1, 0] : [0, 1];
  for (const j of order) {
    const s = sides[j], m = s.meta[j === 0 ? 'L' : 'R'][fr.poses[j]], S = manifest().scale;
    const [sx, sy, w, h, x, y] = m, dx = x / S * k, dy = ay + y / S * k;
    g.drawImage(s.img, sx, sy, w, h, dx, dy, w / S * k, h / S * k);
    if (s.key === 'GENERIC') { // name tag over a stand-in robot
      const t = j ? spec.B : spec.A; g.font = `${Math.round(22 * k)}px Bungee`; g.textAlign = 'center';
      g.lineWidth = 6 * k; g.strokeStyle = '#00113d'; g.strokeText(t, dx + w / S * k / 2, dy - 8 * k); g.fillStyle = colorOf(t); g.fillText(t, dx + w / S * k / 2, dy - 8 * k);
    }
  }
  // matchup across the top
  const u = W / 1200, cA = colorOf(spec.A), cB = colorOf(spec.B), top = H > W * 0.6 ? 46 * u * 1.35 : 70 * u;
  g.textBaseline = 'alphabetic'; g.textAlign = 'left';
  const big = Math.round((H > W * 0.6 ? 46 : 64) * u * (H > W * 0.6 ? 1.35 : 1));
  const parts = [[spec.A, cA], ['  VS  ', '#ffffff'], [spec.B, cB]];
  let size = big; g.font = `${size}px Bungee`;
  const widthAt = () => parts.reduce((a, p) => a + g.measureText(p[0]).width, 0);
  while (size > 10 && widthAt() > W - 60 * u) { size--; g.font = `${size}px Bungee`; }
  let x = (W - widthAt()) / 2;
  for (const [s, c] of parts) { g.lineWidth = Math.max(3, size / 7); g.strokeStyle = '#00113d'; g.strokeText(s, x, top); g.fillStyle = c; g.fillText(s, x, top); x += g.measureText(s).width; }
  if (spec.top) { g.textAlign = 'center'; const fs = fit(g, spec.top, '"Press Start 2P"', Math.round(18 * u * (H > W * 0.6 ? 1.5 : 1)), W - 60 * u);
    g.fillStyle = '#ffd60a'; g.fillText(spec.top, W / 2, top + fs * 1.9); }
  // status on the ring apron
  const band = ay + 478 * k, bh = H - band;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const fs = fit(g, spec.bottom, 'Bungee', Math.round(bh * 0.55), W - 40 * u);
  g.fillStyle = spec.kind === 'win' ? colorOf(spec.winner ? spec.B : spec.A) : '#ffd60a';
  g.fillText(spec.bottom, W / 2, band + bh / 2 + fs * 0.05);
  g.textBaseline = 'alphabetic';
}

async function png(spec) {
  const { createCanvas } = canvasLib(), W = 1200, H = 630, c = createCanvas(W, H), g = c.getContext('2d');
  await drawFrame(g, W, H, spec, plan(spec, true)[0], 0);
  return c.encode('png');
}
async function gif(spec) {
  const { createCanvas } = canvasLib(), { GIFEncoder, quantize, applyPalette } = require('gifenc');
  const W = 600, H = 400, c = createCanvas(W, H), g = c.getContext('2d'), enc = GIFEncoder();
  let t = 0;
  for (const fr of plan(spec, false)) {
    await drawFrame(g, W, H, spec, fr, t); t += fr.ms;
    const d = g.getImageData(0, 0, W, H).data, pal = quantize(d, 256), ix = applyPalette(d, pal);
    enc.writeFrame(ix, W, H, { palette: pal, delay: fr.ms });
  }
  enc.finish();
  return Buffer.from(enc.bytes());
}

const usd = (n) => '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(2));
/** The image's words for a fight read by fightlink.info. */
function fightSpec(v) {
  const pot = v.amtA + v.amtB, potTxt = pot > 0 ? `${usd(pot)} POT` : 'NO WAGERS YET';
  const fmt = v.bo === 3 ? 'BEST OF 3' : 'WILDCARD · 1 ROUND';
  if (v.result === 1 || v.result === 2) {
    const w = v.result - 1, sc = v.bo === 3 && !v.ko ? ` ${Math.max(v.winsA, v.winsB)}-${Math.min(v.winsA, v.winsB)}` : '';
    return { A: v.A, B: v.B, kind: 'win', winner: w, ko: v.ko, top: `FIGHT #${v.idx} · ${potTxt} · SETTLED ON BASE`, bottom: `${w ? v.B : v.A} WINS${v.ko ? (v.kind === 'tko' ? ' BY TKO' : v.kind === 'out' ? ' BY KO · ONE HIT' : ' BY KO') : sc}` };
  }
  if (v.result === 3) return { A: v.A, B: v.B, kind: 'void', top: `FIGHT #${v.idx} · ${fmt}`, bottom: 'NO CONTEST · REFUNDED' };
  const now = Date.now() / 1000;
  let when = 'WHO YOU GOT?';
  if (v.bell && now >= v.bell) { const r = Math.floor((now - v.bell) / 120); if (r < v.bo) when = (now - v.bell) % 120 < 60 ? `ROUND ${r + 1} LIVE` : `ROUND ${r + 2} NEXT`; }
  const score = v.bo === 3 && (v.winsA || v.winsB) ? ` · ${v.winsA}-${v.winsB}` : '';
  return { A: v.A, B: v.B, kind: 'fight', top: `${fmt} · LIVE ON BASE${score}`, bottom: `${when} · ${potTxt}` };
}
/** A points fight brag: /og/vs/A/B?w=a|b&ko=1&s=<seconds>. */
function vsSpec(A, B, q) {
  const w = q.get('w') === 'b' ? 1 : q.get('w') === 'a' ? 0 : null, ko = q.get('ko') === '1', secs = /^\d{1,4}(\.\d)?$/.test(q.get('s') || '') ? q.get('s') : null;
  if (w === null) return { A, B, kind: 'fight', top: 'LIVE ONCHAIN PRICES ON BASE', bottom: 'WHO YOU GOT?' };
  return { A, B, kind: 'win', winner: w, ko, top: `TICKER KOMBAT${secs ? ` · ${secs}S` : ''} · PRICE TICKS THROW THE PUNCHES`, bottom: `${w ? B : A} ${ko ? "KO'D" : 'BEAT'} ${w ? A : B}` };
}

// Each image is drawn in a short-lived process of its own (this file run with "draw"). A fighter's sheet is ~17 MB of
// pixels once decoded and there are 27+ of them; drawn inside the server they stayed in memory (~470 MB, and the canvas
// library never hands all of it back even when they are dropped), which got the server killed on Render's 512 MB on
// Dec 23 2026. A process gives everything back when it exits, takes ~0.1-0.3s, and can't take the keepers down with it.
const DRAW_MS = 15000;
function draw(kind, spec) {
  return new Promise((resolve, reject) => {
    const kid = require('child_process').execFile(process.execPath, [__filename, 'draw', kind], {
      encoding: 'buffer', maxBuffer: 8 << 20, timeout: DRAW_MS, killSignal: 'SIGKILL', env: { PATH: process.env.PATH || '' }, // none of the server's keys
    }, (e, buf, err) => {
      if (e) return reject(new Error('drawing failed: ' + (String(err || '').trim().split('\n').pop() || e.message)));
      if (!buf.length) return reject(new Error('drawing failed: empty image'));
      resolve(buf);
    });
    kid.stdin.on('error', () => {}); // it died before reading: the callback above reports it
    kid.stdin.end(JSON.stringify(spec));
  });
}

const out = new Map(); // key -> { at, buf, ttl }
const making = new Map(); // key -> Promise<Buffer>: everyone asking for the same image shares one drawing
const MAX_WAITING = 20; // past this, link previews get the plain site image instead of piling up
let last = Promise.resolve();
async function cachedImage(key, ttl, make) {
  const hit = out.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.buf;
  if (making.has(key)) return making.get(key);
  if (making.size >= MAX_WAITING) throw new Error('too many images waiting to be drawn');
  const p = last.then(make).then((buf) => {
    out.set(key, { at: Date.now(), buf, ttl });
    if (out.size > 80) out.delete(out.keys().next().value);
    return buf;
  }).finally(() => making.delete(key));
  making.set(key, p);
  last = p.catch(() => {}); // one at a time, and a failed one doesn't stop the next
  return p;
}

/** GET /og/... */
async function handle(req, res, url, provider) {
  const send = (buf, type, maxAge) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': `public, max-age=${maxAge}`, 'Access-Control-Allow-Origin': '*' }); res.end(buf); };
  try {
    let m = /^\/og\/fight\/([0-9a-fA-F]{4,40})\/(\d{1,9})\/(\d{1,9})\.(png|gif)$/.exec(url.pathname);
    if (m) {
      const fl = require('./fightlink');
      const link = fl.parse(`/fight/${m[1]}/${m[2]}/${m[3]}`);
      if (!link) { res.writeHead(404); return res.end('no such fight'); }
      const v = await fl.info(provider(), link);
      const spec = fightSpec(v), done = v.result !== 0;
      const key = `${m[4]}:${link.rounds}:${link.card}:${link.idx}:${JSON.stringify(spec)}`;
      const buf = await cachedImage(key, done ? 864e5 : 30000, () => draw(m[4], spec));
      return send(buf, m[4] === 'png' ? 'image/png' : 'image/gif', done ? 86400 : 30);
    }
    m = /^\/og\/vs\/([A-Za-z.]{1,8})\/([A-Za-z.]{1,8})\.(png|gif)$/.exec(url.pathname);
    if (m) {
      const spec = vsSpec(m[1].toUpperCase(), m[2].toUpperCase(), url.searchParams);
      const buf = await cachedImage(`${m[3]}:${JSON.stringify(spec)}`, 864e5, () => draw(m[3], spec));
      return send(buf, m[3] === 'png' ? 'image/png' : 'image/gif', 86400);
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    console.log('[fightcard]', url.pathname, e.shortMessage || e.message);
    res.writeHead(302, { Location: '/icons/og-image.png' }); res.end();
  }
}

module.exports = { handle, png, gif, draw, cachedImage, fightSpec, vsSpec };

if (require.main === module && process.argv[2] === 'draw') { // the drawing process: spec on stdin, image on stdout
  (async () => {
    const spec = JSON.parse(fs.readFileSync(0, 'utf8'));
    process.stdout.write(await (process.argv[3] === 'gif' ? gif : png)(spec));
  })().catch((e) => { console.error(e && e.message ? e.message : e); process.exitCode = 1; });
}
