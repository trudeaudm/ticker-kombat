// Renders every themed fighter into sprite sheets for the share images (fightcard.js), using the arena's own
// drawing code in web/index.html, so the share images show exactly the robots players see.
//
//   node script/render-fighters.js                 # every fighter with a theme in web/index.html
//   node script/render-fighters.js HIMS,XYZ        # add or refresh some tickers
//
// Needs Playwright with Chromium (not a dependency of the site; `npx playwright install chromium` once).
// Writes assets/fighters/<TICKER>.webp (one row per corner, one column per pose) and assets/fighters/index.json.
// Re-run after changing how fighters look, and commit the results.
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'assets', 'fighters');
const S = 1.25; // sprites are drawn at 1.25x arena scale: the 1200px link preview is the arena at 1.25x
// Poses, in the order fightcard.js expects them. Idle bobs with the clock; punch/hit/ko as in a fight; dance = victory routine.
const POSES = [
  ['idle0', { t: 0 }], ['idle1', { t: 280 }], ['idle2', { t: 560 }], ['idle3', { t: 840 }],
  ['punch0', { t: 0, punch: 0.92 }], ['punch1', { t: 0, punch: 0.82 }], ['punch2', { t: 0, punch: 0.76 }],
  ['hit', { t: 0, hit: 1 }], ['ko', { t: 0, ko: 1 }],
  ['dance0', { dance: 0 }], ['dance1', { dance: 180 }], ['dance2', { dance: 360 }], ['dance3', { dance: 540 }], ['dance4', { dance: 720 }], ['dance5', { dance: 900 }],
];

(async () => {
  const { chromium } = require('playwright');
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'));
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/?') || req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(html); }
    const f = path.join(ROOT, 'web', decodeURIComponent(req.url.split('?')[0]));
    if (f.startsWith(path.join(ROOT, 'web')) && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200); return res.end(fs.readFileSync(f)); }
    res.writeHead(404); res.end('{}');
  }).listen(0);
  const port = srv.address().port;
  const b = await chromium.launch();
  const p = await b.newPage();
  p.on('pageerror', (e) => console.log('[page]', e.message));
  await p.goto(`http://localhost:${port}/?tkdebug`, { waitUntil: 'load' });
  await p.evaluate(() => document.fonts.ready);
  await p.waitForFunction(() => window.__tk && window.__tk.shot);
  let list = process.argv[2] ? process.argv[2].split(',').map((x) => x.trim().toUpperCase()).filter(Boolean) : null;
  if (!list) list = await p.evaluate(() => [...new Set((document.body.innerHTML.match(/const THEME=\{[\s\S]*?\n\};/) || [''])[0].match(/\b[A-Z]{2,5}(?=:\{head)/g) || [])]);
  if (!list.length) list = (fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8').match(/const THEME=\{[\s\S]*?\n\};/)[0].match(/\b[A-Z.]{2,6}(?=:\{head)/g));
  // load logos first (they draw on the robots once loaded)
  await p.evaluate((L) => { for (const t of L) { __tk.shot(t, 1, {}); } }, list);
  await p.waitForTimeout(4000);
  fs.mkdirSync(OUT, { recursive: true });
  const idxFile = path.join(OUT, 'index.json');
  const index = fs.existsSync(idxFile) ? JSON.parse(fs.readFileSync(idxFile, 'utf8')) : { scale: S, poses: [], fighters: {} };
  index.scale = S; index.poses = POSES.map((x) => x[0]); index.arena = [960, 540];
  if (!process.argv[2]) list.push('GENERIC'); // stand-in for stocks without a sheet: a blank chest plate (fightcard.js tags it)
  for (const t of list) {
    const r = await p.evaluate(({ t: T, POSES, S }) => {
      const t = T === 'GENERIC' ? ' ' : T;
      const frames = [];
      let info = null;
      for (const dir of [1, -1]) for (const [, o] of POSES) {
        const c = __tk.shot(t, dir, o, S); info = c.info; const g = c.getContext('2d');const d = g.getImageData(0, 0, c.width, c.height).data;
        let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
        for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) if (d[(y * c.width + x) * 4 + 3] > 4) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        if (x1 < 0) { x0 = y0 = 0; x1 = y1 = 0; }
        frames.push({ c, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
      }
      const n = frames.length / 2, cw = Math.max(...frames.map((f) => f.w)), rh = [0, 1].map((k) => Math.max(...frames.slice(k * n, k * n + n).map((f) => f.h)));
      const sheet = document.createElement('canvas'); sheet.width = cw * n; sheet.height = rh[0] + rh[1];
      const sg = sheet.getContext('2d'), meta = [[], []];
      frames.forEach((f, i) => { const k = i < n ? 0 : 1, j = i % n, sx = j * cw, sy = k ? rh[0] : 0;
        sg.drawImage(f.c, f.x, f.y, f.w, f.h, sx, sy, f.w, f.h); meta[k].push([sx, sy, f.w, f.h, f.x, f.y]); });
      return { png: sheet.toDataURL('image/webp', 0.9), meta, info };
    }, { t, POSES, S });
    fs.writeFileSync(path.join(OUT, t + '.webp'), Buffer.from(r.png.split(',')[1], 'base64'));
    // per corner (L = left, facing right; R = right, facing left): [sheet x, sheet y, w, h, arena x, arena y] per pose, at scale S
    index.fighters[t] = { c: r.info.c, d: r.info.d, nick: r.info.nick, L: r.meta[0], R: r.meta[1] };
    console.log(t, fs.statSync(path.join(OUT, t + '.webp')).size, 'bytes');
  }
  fs.writeFileSync(idxFile, JSON.stringify(index));
  await b.close(); srv.close();
})();
