/* Ticker Kombat fighters: one absurd character per stock, built on its story and look.
   Cosmetic only. The arena (web/index.html) calls these through a guard: if any part throws, that fighter falls
   back to the plain robot and the fight, trades feed and betting carry on. No company logos are drawn here.

   Coordinates are the fighter's own frame: feet at (0,0), y up is negative, dir = +1 faces right, -1 faces left.
   The default rig puts the head top at o.hy (= -250 + bob), the torso from about -206 to -76, the hips at -80.

   A character can give:
     nick, c (main color), d (dark color)            build: limb sizes and feet for the arena rig (see BUILD in index.html)
     head(g,o)  replaces the robot head              torso(g,o)  replaces the torso (the ticker plate still goes on top)
     back(g,o)  drawn behind the torso               front(g,o)  drawn over the torso, after the plate
     hand(g,o)  replaces the glove: o.x, o.y, o.front, o.s (size)       aura(g,o)  drawn behind the whole fighter
     foot(g,o)  replaces a foot: o.x, o.y           plateY: where the ticker plate sits (default -170, null hides it)
     moves: three specials [name, kind, prop]: [0] big price move, [1] whale trade, [2] four-hit streak
     quips: trash talk                              dance: name of the victory routine
   Move kinds are animated in index.html (special/spPose/drawSpecial); props are drawn by TKF.prop below. */
(function () {
  'use strict';
  const PI = Math.PI, TAU = PI * 2;
  /* ---------- tiny drawing helpers ---------- */
  function rr(g, x, y, w, h, r) { r = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2)); g.beginPath(); g.moveTo(x + r, y); g.lineTo(x + w - r, y); g.quadraticCurveTo(x + w, y, x + w, y + r); g.lineTo(x + w, y + h - r); g.quadraticCurveTo(x + w, y + h, x + w - r, y + h); g.lineTo(x + r, y + h); g.quadraticCurveTo(x, y + h, x, y + h - r); g.lineTo(x, y + r); g.quadraticCurveTo(x, y, x + r, y); g.closePath(); }
  function box(g, x, y, w, h, r, col) { g.fillStyle = col; rr(g, x, y, w, h, r); g.fill(); }
  function dot(g, x, y, r, col) { g.fillStyle = col; g.beginPath(); g.arc(x, y, Math.max(0, r), 0, TAU); g.fill(); }
  function ring(g, x, y, r, col, w) { g.strokeStyle = col; g.lineWidth = w; g.beginPath(); g.arc(x, y, Math.max(0, r), 0, TAU); g.stroke(); }
  function poly(g, pts, col) { g.fillStyle = col; g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.closePath(); g.fill(); }
  function line(g, pts, col, w, cap) { g.strokeStyle = col; g.lineWidth = w; g.lineCap = cap || 'round'; g.lineJoin = 'round'; g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.stroke(); }
  function txt(g, s, x, y, size, col, font, align) { g.font = `${size}px ${font || 'Bungee'}`; g.textAlign = align || 'center'; g.fillStyle = col; g.fillText(s, x, y); }
  function ell(g, x, y, rx, ry, rot, col) { g.fillStyle = col; g.beginPath(); g.ellipse(x, y, Math.max(0, rx), Math.max(0, ry), rot || 0, 0, TAU); g.fill(); }
  /* cartoon eyes: white, pupil looking toward the opponent; hurt = X eyes */
  function eyes(g, o, x, y, r, gap, opt) {
    opt = opt || {}; const dir = o.dir;
    for (const s of [-1, 1]) {
      const ex = x + s * gap;
      if (o.hurt) { /* light socket + dark outline so the X reads on any face colour (red heads hid a red X) */ dot(g, ex, y, r * 1.15, opt.sock || '#fff'); for (const [c, w] of [['#111', Math.max(2, r * .45) + 3], [opt.x || '#ff3b5c', Math.max(2, r * .45)]]) { line(g, [[ex - r * .7, y - r * .7], [ex + r * .7, y + r * .7]], c, w); line(g, [[ex + r * .7, y - r * .7], [ex - r * .7, y + r * .7]], c, w); } continue; }
      dot(g, ex, y, r, opt.white || '#fff'); dot(g, ex + dir * r * .38, y + (opt.down || 0), r * (opt.pupil || .52), opt.iris || '#111');
      dot(g, ex + dir * r * .38 - r * .18, y - r * .2, r * .16, '#fff');
    }
    if (opt.brow) { g.strokeStyle = opt.browC || '#111'; g.lineWidth = Math.max(2, r * .4); g.lineCap = 'round'; for (const s of [-1, 1]) { const ex = x + s * gap; g.beginPath(); g.moveTo(ex - r, y - r * 1.25 + (s * dir > 0 ? r * .5 : -r * .1) * opt.brow); g.lineTo(ex + r, y - r * 1.25 + (s * dir > 0 ? -r * .1 : r * .5) * opt.brow); g.stroke(); } }
  }
  function mouth(g, o, x, y, w, kind, col) {
    g.strokeStyle = col || '#111'; g.lineWidth = 3; g.lineCap = 'round'; g.beginPath();
    if (o.hurt || kind === 'o') { g.ellipse(x, y + 2, w * .28, w * .34, 0, 0, TAU); g.fillStyle = '#3a0010'; g.fill(); g.stroke(); return; }
    if (kind === 'grin') { g.moveTo(x - w / 2, y - 2); g.quadraticCurveTo(x, y + w * .55, x + w / 2, y - 2); g.closePath(); g.fillStyle = '#fff'; g.fill(); g.stroke(); g.beginPath(); g.moveTo(x - w / 2 + 3, y + 3); g.lineTo(x + w / 2 - 3, y + 3); g.stroke(); return; }
    if (kind === 'flat') { g.moveTo(x - w / 2, y); g.lineTo(x + w / 2, y); g.stroke(); return; }
    if (kind === 'smirk') { g.moveTo(x - w / 2, y); g.quadraticCurveTo(x, y + 4, x + w / 2 * o.dir, y - 6); g.stroke(); return; }
    g.moveTo(x - w / 2, y); g.quadraticCurveTo(x, y + w * .4, x + w / 2, y); g.stroke();
  }
  const glint = (g, x, y, s) => { g.save(); g.globalAlpha = .7; ell(g, x, y, 4 * s, 9 * s, -.6, '#fff'); g.restore(); };
  /* a boxing glove in any color (used by fallbacks and a few characters) */
  function glove(g, o, col, cuff) { const r = (o.front ? 21 : 17) * o.s; dot(g, o.x, o.y, r, col); dot(g, o.x - o.dir * r * .3, o.y + r * .3, r * .42, '#00000030'); box(g, o.x - o.dir * r * 1.1 - 6, o.y - r * .55, 12, r * 1.1, 4, cuff || '#fff'); glint(g, o.x + o.dir * r * .3, o.y - r * .4, r / 21); }
  const tsec = (o) => o.t / 1000;

  /* ---------- props: thrown, dropped and conjured by the specials ---------- */
  const PROPS = {
    steelball(g, s) { const gr = g.createRadialGradient(-6 * s, -6 * s, 2, 0, 0, 20 * s); gr.addColorStop(0, '#fff'); gr.addColorStop(1, '#6c7480'); g.fillStyle = gr; g.beginPath(); g.arc(0, 0, 20 * s, 0, TAU); g.fill(); },
    stand(g, s) { g.scale(s, s); box(g, -50, 30, 100, 12, 4, '#d0d4da'); poly(g, [[-8, 30], [8, 30], [26, -40], [10, -40]], '#b9bec6'); box(g, -60, -60, 120, 24, 6, '#e7e9ec'); box(g, 30, -32, 46, 22, 4, '#fff'); txt(g, '$999', 53, -15, 14, '#e0002a'); },
    tombstone(g, s) { g.scale(s, s); g.fillStyle = '#8b93a3'; g.beginPath(); g.moveTo(-42, 50); g.lineTo(-42, -20); g.arc(0, -20, 42, PI, 0); g.lineTo(42, 50); g.closePath(); g.fill(); g.fillStyle = '#6b7383'; g.fillRect(-50, 44, 100, 12); txt(g, 'RIP', 0, -10, 24, '#3d4352'); txt(g, 'YOUR', 0, 12, 10, '#3d4352', '"Press Start 2P"'); txt(g, 'STOCK', 0, 28, 10, '#3d4352', '"Press Start 2P"'); },
    parcel(g, s) { g.scale(s, s); box(g, -36, -30, 72, 60, 4, '#c8955a'); g.fillStyle = '#e9c48f'; g.fillRect(-6, -30, 12, 60); box(g, 10, 4, 22, 16, 2, '#fff'); txt(g, 'FRAGILE', -16, -8, 8, '#d22', '"Press Start 2P"'); },
    keys(g, s) { g.scale(s, s); ['CTRL', 'ALT', 'DEL'].forEach((k, i) => { const x = -70 + i * 50; box(g, x - 22, -22, 44, 44, 6, '#e8e8e8'); box(g, x - 18, -20, 36, 34, 5, '#fff'); txt(g, k, x, 2, 9, '#222', '"Press Start 2P"'); }); },
    papers(g, s) { g.scale(s, s); for (let i = 0; i < 9; i++) { box(g, -40 + Math.sin(i * 2.1) * 6, 40 - i * 11, 80, 10, 2, i % 2 ? '#f4f1e8' : '#fff'); } txt(g, '1M TOKENS', 0, -64, 10, '#d97757', '"Press Start 2P"'); },
    moneybag(g, s) { g.scale(s, s); ell(g, 0, 10, 40, 36, 0, '#8a6b3a'); poly(g, [[-14, -26], [14, -26], [22, -44], [-22, -44]], '#8a6b3a'); line(g, [[-16, -26], [16, -26]], '#ffd23f', 5); txt(g, '$', 0, 26, 36, '#ffd23f'); txt(g, 'BAILOUT', 0, -50, 8, '#fff', '"Press Start 2P"'); },
    calendar(g, s) { g.scale(s, s); box(g, -44, -50, 88, 100, 6, '#fff'); box(g, -44, -50, 88, 26, 6, '#e0002a'); txt(g, 'COMING', 0, -32, 9, '#fff', '"Press Start 2P"'); txt(g, '2027', 0, 18, 26, '#222'); txt(g, 'MAYBE', 0, 40, 8, '#888', '"Press Start 2P"'); },
    halt(g, s) { g.scale(s, s); box(g, -14, -80, 28, 50, 6, '#6b3e1f'); box(g, -60, -34, 120, 30, 6, '#3d2712'); box(g, -64, -6, 128, 30, 4, '#e0002a'); txt(g, 'HALTED', 0, 15, 15, '#fff'); },
    soldout(g, s) { g.scale(s, s); box(g, -70, -24, 140, 48, 8, '#e0002a'); txt(g, 'SOLD OUT', 0, 9, 20, '#fff'); },
    gpu(g, s) { g.scale(s, s); box(g, -34, -14, 68, 28, 4, '#1b1b1b'); for (const x of [-16, 16]) { dot(g, x, 0, 10, '#333'); ring(g, x, 0, 10, '#76b900', 2); } box(g, -34, 12, 68, 5, 2, '#c9a400'); },
    cash(g, s) { g.scale(s, s); box(g, -26, -12, 52, 24, 3, '#3a8f3a'); ring(g, 0, 0, 7, '#bfe3bf', 2); txt(g, '$', 0, 5, 12, '#d8f5d8'); },
    panel(g, s) { g.scale(s, s); poly(g, [[-30, -16], [30, -20], [26, 18], [-28, 14]], '#c9ced6'); line(g, [[-30, -16], [30, -20], [26, 18], [-28, 14], [-30, -16]], '#6b7280', 2); },
    dice(g, s) { g.scale(s, s); box(g, -22, -22, 44, 44, 8, '#fff'); for (const [x, y] of [[-10, -10], [10, 10], [0, 0], [10, -10], [-10, 10]]) dot(g, x, y, 4, '#4285f4'); },
    peanut(g, s) { g.scale(s, s); ell(g, -5, 0, 8, 6, .4, '#f4f1e8'); ell(g, 5, 2, 8, 6, .4, '#f4f1e8'); },
    diamond(g, s) { g.scale(s, s); poly(g, [[-16, -6], [-8, -16], [8, -16], [16, -6], [0, 18]], '#7fe7ff'); poly(g, [[-8, -16], [0, -6], [8, -16]], '#d9fbff'); line(g, [[-16, -6], [16, -6]], '#3ab7d8', 2); },
    sd(g, s) { g.scale(s, s); poly(g, [[-12, -16], [6, -16], [12, -10], [12, 16], [-12, 16]], '#111'); box(g, -10, -14, 18, 10, 1, '#e2231a'); for (let i = 0; i < 4; i++) g.fillStyle = '#ffd23f', g.fillRect(-9 + i * 5, 9, 3, 6); },
    chopsticks(g, s) { g.scale(s, s); box(g, -8, -260, 16, 220, 3, '#5a6272'); for (const k of [-1, 1]) { g.save(); g.rotate(k * .25); box(g, -6 + k * 10, -50, 12, 110, 3, '#7a8396'); g.restore(); } },
    invoice(g, s) { g.scale(s, s); box(g, -20, -26, 40, 52, 2, '#fff'); for (let i = 0; i < 4; i++) { g.fillStyle = '#ccc'; g.fillRect(-14, -18 + i * 8, 28, 3); } txt(g, '$$$', 0, 20, 10, '#c74634'); },
    gavel(g, s) { g.scale(s, s); box(g, -6, -10, 12, 120, 4, '#7a4a22'); box(g, -40, -40, 80, 34, 8, '#5a3214'); box(g, -44, -36, 8, 26, 3, '#c9a400'); box(g, 36, -36, 8, 26, 3, '#c9a400'); },
    chain(g, s) { g.scale(s, s); for (let i = -3; i <= 3; i++) { g.strokeStyle = '#aab'; g.lineWidth = 4; g.beginPath(); g.ellipse(i * 14, 0, 9, 6, i % 2 ? 0 : PI / 2, 0, TAU); g.stroke(); } },
    lock(g, s) { g.scale(s, s); g.strokeStyle = '#bbb'; g.lineWidth = 8; g.beginPath(); g.arc(0, -14, 18, PI, 0); g.stroke(); box(g, -28, -14, 56, 44, 6, '#e0b100'); dot(g, 0, 4, 6, '#222'); },
    petal(g, s) { g.scale(s, s); ell(g, 0, 0, 7, 13, .5, '#ffd60a'); },
    pill(g, s) { g.scale(s, s); g.save(); g.rotate(.6); box(g, -16, -7, 32, 14, 7, '#fff'); g.fillStyle = '#c96a4a'; rr(g, 0, -7, 16, 14, 7); g.fill(); g.fillRect(0, -7, 6, 14); g.restore(); },
    popcorn(g, s) { g.scale(s, s); for (const [x, y] of [[-5, 0], [5, 0], [0, -5]]) dot(g, x, y, 6, '#fff8dc'); dot(g, 1, -1, 3, '#f5d27a'); },
    dollar(g, s) { g.scale(s, s); dot(g, 0, 0, 16, '#5fb8ff'); ring(g, 0, 0, 12, '#fff', 2); txt(g, '$1', 0, 5, 11, '#fff'); },
    ant(g, s) { g.scale(s, s); dot(g, -12, 0, 6, '#3d1d10'); dot(g, 0, 0, 5, '#3d1d10'); dot(g, 12, -2, 7, '#3d1d10'); for (const x of [-6, 0, 6]) line(g, [[x, 2], [x - 4, 10]], '#3d1d10', 2); line(g, [[16, -7], [22, -16]], '#3d1d10', 2); },
    plus(g, s) { g.scale(s, s); txt(g, '+++', 0, 10, 26, '#7fd3ff'); },
    star(g, s) { g.scale(s, s); g.fillStyle = '#ffd60a'; g.beginPath(); for (let i = 0; i < 10; i++) { const r = i % 2 ? 8 : 18, a = i / 10 * TAU - PI / 2; g.lineTo(Math.cos(a) * r, Math.sin(a) * r); } g.closePath(); g.fill(); g.strokeStyle = '#7a5b00'; g.lineWidth = 2; g.stroke(); },
    packet(g, s) { g.scale(s, s); box(g, -16, -10, 32, 20, 3, '#ff3b8a'); txt(g, '01', 0, 5, 9, '#fff', '"Press Start 2P"'); },
    camera(g, s) { g.scale(s, s); box(g, -20, -10, 34, 20, 4, '#ddd'); dot(g, 14, 0, 8, '#222'); dot(g, 16, 0, 3, '#ff3b5c'); },
    gascan(g, s) { g.scale(s, s); box(g, -16, -18, 32, 36, 4, '#e0002a'); box(g, 4, -26, 10, 10, 2, '#e0002a'); txt(g, 'GAS', 0, 6, 9, '#fff', '"Press Start 2P"'); },
    coin(g, s) { g.scale(s, s); dot(g, 0, 0, 14, '#ffd23f'); ring(g, 0, 0, 10, '#b38f00', 2); },
    paste(g, s) { g.scale(s, s); ell(g, 0, 0, 22, 14, .3, '#c0c4cc'); ell(g, -6, -4, 8, 4, .3, '#eef'); },
    wafer(g, s) { g.scale(s, s); ell(g, 0, 0, 30, 10, 0, '#b8c4e6'); g.strokeStyle = '#7b8cc6'; g.lineWidth = 1; for (let i = -2; i <= 2; i++) { g.beginPath(); g.moveTo(i * 10, -8); g.lineTo(i * 10, 8); g.stroke(); } },
    chip(g, s) { g.scale(s, s); for (let i = 0; i < 4; i++) { g.fillStyle = '#ccc'; g.fillRect(-20, -12 + i * 7, 6, 3); g.fillRect(14, -12 + i * 7, 6, 3); } box(g, -15, -15, 30, 30, 3, '#222'); box(g, -8, -8, 16, 16, 2, '#cc092f'); },
    sun(g, s) { g.scale(s, s); dot(g, 0, 0, 30, '#ffd60a'); for (let i = 0; i < 12; i++) { const a = i / 12 * TAU; line(g, [[Math.cos(a) * 36, Math.sin(a) * 36], [Math.cos(a) * 50, Math.sin(a) * 50]], '#ffd60a', 5); } },
    feed(g, s) { g.scale(s, s); box(g, -26, -46, 52, 92, 8, '#111'); box(g, -22, -40, 44, 80, 4, '#fff'); for (let i = 0; i < 4; i++) { box(g, -18, -36 + i * 20, 36, 14, 3, ['#1877f2', '#ff3b8a', '#ffd60a', '#00c27a'][i]); } },
    eye(g, s) { g.scale(s, s); ell(g, 0, 0, 30, 18, 0, '#fff'); dot(g, 0, 0, 12, '#e0002a'); dot(g, 0, 0, 5, '#111'); },
    garden(g, s) { g.scale(s, s); box(g, -10, -120, 20, 120, 3, '#f2f3f5'); },
    captcha(g, s) { g.scale(s, s); for (let i = 0; i < 3; i++)for (let j = 0; j < 3; j++) { g.strokeStyle = '#fff'; g.lineWidth = 4; g.strokeRect(-60 + i * 40, -60 + j * 40, 40, 40); } },
    barrier(g, s) { g.scale(s, s); for (let i = 0; i < 4; i++) { g.fillStyle = i % 2 ? '#fff' : '#ff6a00'; g.fillRect(-70 + i * 35, -10, 35, 20); } box(g, -64, 10, 8, 40, 2, '#888'); box(g, 56, 10, 8, 40, 2, '#888'); },
    box(g, s) { g.scale(s, s); box(g, -60, -60, 120, 120, 6, '#c8955a'); g.fillStyle = '#e9c48f'; g.fillRect(-8, -60, 16, 120); },
    bundle(g, s) { g.scale(s, s); g.strokeStyle = '#ffd60a'; g.lineWidth = 8; g.beginPath(); g.moveTo(-60, 0); g.lineTo(60, 0); g.moveTo(0, -70); g.lineTo(0, 70); g.stroke(); ell(g, -12, -70, 14, 8, -.5, '#ffd60a'); ell(g, 12, -70, 14, 8, .5, '#ffd60a'); },
    skip(g, s) { g.scale(s, s); box(g, -60, -20, 120, 40, 6, '#ffffffdd'); txt(g, 'SKIP INTRO ▶', 0, 6, 11, '#111', '"Press Start 2P"'); },
    phone(g, s) { g.scale(s, s); box(g, -30, -56, 60, 112, 10, '#111'); box(g, -26, -50, 52, 100, 6, '#9fe2ff'); }
  };
  function prop(g, key, x, y, s, rot) {
    const fn = PROPS[key]; g.save(); g.translate(x, y); if (rot) g.rotate(rot);
    try { if (fn) fn(g, s || 1); else PROPS.star(g, s || 1); } finally { g.restore(); }
  }

  /* ---------- the roster ---------- */
  const C = {};

  /* NVIDIA: a GPU wearing a leather jacket, fans for eyes, its 16-pin power plug on fire */
  C.NVDA = {
    nick: 'The Meltdown', c: '#76b900', d: '#141414', build: { body: 'vtaper', arm: 1.25, armS: 'piston', leg: 1.15, foot: 'boot', glove: 1.1 },
    torso(g, o) {
      const y = o.y0; poly(g, [[-60, -196 + y], [60, -196 + y], [40, -78 + y], [-40, -78 + y]], '#151515');
      poly(g, [[-18, -200 + y], [18, -200 + y], [0, -120 + y]], '#76b900');
      for (const s of [-1, 1]) poly(g, [[s * 20, -202 + y], [s * 54, -196 + y], [s * 30, -150 + y], [s * 8, -132 + y]], '#262626');
      line(g, [[0, -122 + y], [0, -82 + y]], '#999', 3);
      g.save(); g.globalAlpha = .18; poly(g, [[-50, -192 + y], [-30, -192 + y], [-22, -90 + y], [-36, -90 + y]], '#fff'); g.restore();
    },
    plateY: -126,
    head(g, o) {
      const hy = o.hy, t = tsec(o);
      box(g, -48, hy + 6, 96, 50, 8, '#1d1d1d'); box(g, -48, hy + 50, 96, 6, 3, '#76b900'); box(g, -44, hy + 56, 40, 6, 1, '#c9a400');
      for (const s of [-1, 1]) {
        const x = s * 22 + o.dir * 2, y = hy + 30; dot(g, x, y, 18, '#2b2b2b'); ring(g, x, y, 18, '#76b900', 3);
        if (o.hurt) { line(g, [[x - 9, y - 9], [x + 9, y + 9]], '#ff3b5c', 4); line(g, [[x + 9, y - 9], [x - 9, y + 9]], '#ff3b5c', 4); continue; }
        g.save(); g.translate(x, y); g.rotate(t * 14 * s); for (let i = 0; i < 5; i++) { g.rotate(TAU / 5); ell(g, 8, 0, 8, 3.5, .5, '#4a4a4a'); } g.restore();
        dot(g, x + o.dir * 4, y, 5, '#b6ff3a');
      }
      line(g, [[-38, hy + 12], [-8, hy + 18]], '#76b900', 4); line(g, [[38, hy + 12], [8, hy + 18]], '#76b900', 4);
      /* the melting 16-pin connector, on fire */
      box(g, o.dir * 18 - 14, hy - 6, 28, 14, 3, '#111'); for (let i = 0; i < 4; i++) dot(g, o.dir * 18 - 9 + i * 6, hy + 10 + (i % 2) * 4 + Math.sin(t * 3 + i) * 2, 2.5, '#ff9a2b');
      for (let i = 0; i < 3; i++) { const ph = (t * 2.2 + i / 3) % 1, fx = o.dir * 18 + (i - 1) * 8; g.save(); g.globalAlpha = 1 - ph; poly(g, [[fx - 7, hy - 6], [fx + 7, hy - 6], [fx + Math.sin(t * 9 + i) * 3, hy - 22 - ph * 24]], i === 1 ? '#ffd60a' : '#ff6a2b'); g.restore(); }
    },
    aura(g, o) { const t = tsec(o); for (let i = 0; i < 4; i++) { const ph = (t * .5 + i / 4) % 1; g.save(); g.globalAlpha = .35 * (1 - ph); dot(g, o.dir * 18 + Math.sin(i * 3 + t) * 10, o.hy - 30 - ph * 90, 10 + ph * 18, '#888'); g.restore(); } },
    hand(g, o) { const r = (o.front ? 22 : 17) * o.s, t = tsec(o); dot(g, o.x, o.y, r, '#1d1d1d'); ring(g, o.x, o.y, r - 2, '#76b900', 3); g.save(); g.translate(o.x, o.y); g.rotate(t * 20); for (let i = 0; i < 5; i++) { g.rotate(TAU / 5); ell(g, r * .45, 0, r * .45, r * .18, .5, '#555'); } g.restore(); dot(g, o.x, o.y, r * .22, '#76b900'); },
    moves: [['16-PIN MELTDOWN', 'flame'], ['SOLD OUT', 'trap', 'soldout'], ['MONEY PRINTER GO BRRR', 'rain', 'cash']],
    quips: ['THE MORE YOU BUY THE MORE YOU SAVE', 'I RUN AT 600 WATTS. AND MELTING', 'ALL SOLD OUT. INCLUDING YOU', 'MY JACKET COSTS MORE THAN YOUR CAP'],
    dance: 'THE KEYNOTE JACKET FLEX'
  };

  /* Tesla: a walking stainless wedge with a smashed window and wonky panel gaps, steel balls for fists, rolls on wheels */
  C.TSLA = {
    nick: 'Panel Gap', c: '#c9ced6', d: '#3b3f46', build: { body: 'slim', arm: .95, leg: .95, foot: 'wheel' },
    torso(g, o) {
      const y = o.y0, D = o.dir, gr = g.createLinearGradient(-50, 0, 50, 0); gr.addColorStop(0, '#9aa1ab'); gr.addColorStop(.5, '#e4e7ec'); gr.addColorStop(1, '#8c939e');
      g.fillStyle = gr; g.beginPath(); g.moveTo(-D * 50, -80 + y); g.lineTo(D * 56, -80 + y); g.lineTo(D * 56, -128 + y); g.lineTo(-D * 4, -212 + y); g.lineTo(-D * 50, -186 + y); g.closePath(); g.fill();
      poly(g, [[D * 44, -136 + y], [-D * 4, -200 + y], [-D * 34, -184 + y], [-D * 30, -150 + y]], '#20242b');
      const cx_ = D * 6, cy = -168 + y; g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.beginPath(); for (let i = 0; i < 9; i++) { const a = i / 9 * TAU; g.moveTo(cx_, cy); g.lineTo(cx_ + Math.cos(a) * 26, cy + Math.sin(a) * 18); } g.stroke(); ring(g, cx_, cy, 7, '#fff', 1.5); ring(g, cx_, cy, 14, '#ffffff99', 1);
      line(g, [[D * 56, -126 + y], [D * 56, -122 + y]], '#fff', 5); line(g, [[-D * 50, -104 + y], [D * 56, -104 + y]], '#fff', 2);
      line(g, [[-D * 10, -80 + y], [-D * 14, -134 + y]], '#2a2e35', 3); line(g, [[-D * 6, -80 + y], [-D * 9, -134 + y]], '#2a2e35', 1.5);
      box(g, -D * 40 - 10, -98 + y, 20, 12, 2, '#e82127');
    },
    plateY: -122,
    head(g, o) {
      const hy = o.hy + 18, D = o.dir; poly(g, [[-D * 34, hy + 42], [D * 38, hy + 42], [D * 38, hy + 22], [-D * 2, hy - 2], [-D * 34, hy + 10]], '#d6dae0');
      poly(g, [[D * 30, hy + 20], [-D * 2, hy + 4], [-D * 24, hy + 14], [-D * 20, hy + 24]], '#20242b');
      dot(g, D * 10, hy + 15, 7, '#000'); dot(g, D * 10, hy + 15, 3, o.hurt ? '#ff3b5c' : '#e82127');
      if (o.hurt) line(g, [[D * 4, hy + 10], [D * 16, hy + 22]], '#fff', 1.5);
      box(g, -D * 30 - (D > 0 ? 0 : 30), hy + 26, 30, 12, 2, '#ffd60a'); txt(g, 'FSD', -D * 30 + (D > 0 ? 15 : -15), hy + 36, 9, '#111');
      txt(g, '(SUPERVISED)', D * 4, hy + 54, 6, '#fff', '"Press Start 2P"');
      line(g, [[D * 38, hy + 34], [D * 38, hy + 38]], '#fff', 4);
    },
    hand(g, o) { const r = (o.front ? 20 : 16) * o.s, gr = g.createRadialGradient(o.x - r * .3, o.y - r * .3, 1, o.x, o.y, r); gr.addColorStop(0, '#fff'); gr.addColorStop(1, '#5f6672'); g.fillStyle = gr; g.beginPath(); g.arc(o.x, o.y, r, 0, TAU); g.fill(); },
    moves: [['STEEL BALL TEST', 'throw', 'steelball'], ['FULL SELF-DRIVING', 'fsd'], ['PANEL GAP BARRAGE', 'swarm', 'panel']],
    quips: ['ARMORED GLASS. MOSTLY', 'FULL SELF-PUNCHING NEXT YEAR', 'THE GAPS ARE A FEATURE', 'I DELIVERED. EVENTUALLY'],
    dance: 'THE BRAKE CHECK'
  };

  /* Apple: a phone head with a dynamic-island mouth, a spotless pill body, $999 stands for feet, a dongle belt */
  C.AAPL = {
    nick: 'The Dongle', c: '#f2f3f5', d: '#9aa0a8', build: { body: 'pill', arm: .8, leg: .8, foot: 'round', glove: .95 },
    head(g, o) {
      const hy = o.hy - 8, t = tsec(o); box(g, -32, hy, 64, 76, 13, '#1a1a1c'); const gr = g.createLinearGradient(0, hy, 0, hy + 76); gr.addColorStop(0, '#ff9ac1'); gr.addColorStop(1, '#7ab8ff'); g.fillStyle = gr; rr(g, -28, hy + 4, 56, 68, 10); g.fill();
      const open = o.hurt ? 1 : o.p > .2 ? .7 : (Math.sin(t * 1.3) > .85 ? .5 : 0); box(g, -12 - open * 10, hy + 8, 24 + open * 20, 9 + open * 18, 9, '#000');
      if (open > .4) txt(g, o.hurt ? 'NO!' : '1 MORE', 0, hy + 22 + open * 6, 7, '#fff', '"Press Start 2P"');
      eyes(g, o, o.dir * 3, hy + 40, 9, 12, { iris: '#1a1a1c' }); mouth(g, o, o.dir * 3, hy + 60, 14, 'smirk');
      line(g, [[34, hy + 30], [44, hy + 40]], '#fff', 3); line(g, [[44, hy + 40], [46, hy + 64]], '#fff', 3); /* earbud stems */ box(g, 30, hy + 24, 8, 10, 4, '#fff');
    },
    torso(g, o) {
      const y = o.y0; box(g, -44, -204 + y, 88, 130, 44, '#f6f7f9'); g.save(); g.globalAlpha = .4; box(g, -36, -196 + y, 16, 100, 8, '#fff'); g.restore();
      for (let i = 0; i < 6; i++) { const x = -44 + i * 16; box(g, x, -92 + y, 13, 8, 2, '#fff'); line(g, [[x + 13, -88 + y], [x + 16, -88 + y]], '#bbb', 2); }
      line(g, [[o.dir * 30, -196 + y], [o.dir * 46, -150 + y]], '#bbb', 1.5); box(g, o.dir * 46 - 16, -152 + y, 32, 18, 3, '#fff'); txt(g, '$999', o.dir * 46, -139 + y, 9, '#e0002a');
    },
    plateY: -168,
    foot(g, o) { box(g, o.x - 20, o.y - 4, 40, 6, 3, '#c8ccd2'); poly(g, [[o.x - 4, o.y - 4], [o.x + 4, o.y - 4], [o.x + o.dir * 10, o.y - 22], [o.x + o.dir * 2, o.y - 22]], '#b9bec6'); },
    hand(g, o) { const r = (o.front ? 19 : 15) * o.s; dot(g, o.x, o.y, r, '#fff'); ring(g, o.x, o.y, r, '#d5d8dd', 2); line(g, [[o.x - o.dir * 4, o.y + r], [o.x - o.dir * 8, o.y + r + 16]], '#fff', 3); box(g, o.x - o.dir * 8 - 4, o.y + r + 14, 8, 10, 2, '#ddd'); },
    moves: [['THE $999 STAND', 'drop', 'stand'], ['WALLED GARDEN', 'trap', 'garden'], ['DONGLE WHIP', 'lasso', 'dongle']],
    quips: ['YOU NEED A DONGLE FOR THAT', 'COURAGE.', 'SOLD SEPARATELY', "IT'S NOT A BUG, IT'S A KEYNOTE"],
    dance: 'THE KEYNOTE BOW'
  };

  /* Microsoft: a beige 90s tower PC with a blue-screen CRT head, an hourglass and a mouse pointer for hands */
  C.MSFT = {
    nick: 'Blue Screen', c: '#d8d2c0', d: '#6e6a5e', build: { body: 'box', arm: 1, armS: 'bands', leg: 1, foot: 'boot' },
    torso(g, o) {
      const y = o.y0; box(g, -46, -204 + y, 92, 128, 6, '#d8d2c0'); box(g, -46, -204 + y, 92, 6, 3, '#eee8d6');
      box(g, -34, -128 + y, 68, 8, 2, '#a69f8a'); box(g, -34, -114 + y, 68, 10, 2, '#a69f8a'); box(g, -30, -112 + y, 30, 6, 1, '#3a3a3a');
      dot(g, 30, -96 + y, 3, (Math.floor(o.t / 400) % 2) ? '#3cff6e' : '#1d5c2a'); box(g, -36, -98 + y, 24, 10, 2, '#fff');
      for (let i = 0; i < 4; i++) line(g, [[-38 + i * 6, -86 + y], [-38 + i * 6, -80 + y]], '#8a846f', 2);
    },
    head(g, o) {
      const hy = o.hy - 4, D = o.dir; poly(g, [[-D * 30, hy + 8], [-D * 54, hy + 18], [-D * 54, hy + 50], [-D * 30, hy + 60]], '#bfb8a3');
      box(g, -44, hy, 88, 70, 8, '#d8d2c0'); box(g, -36, hy + 7, 72, 52, 6, '#0a5fd8');
      if (o.hurt) { txt(g, 'FATAL', 0, hy + 28, 9, '#fff', '"Press Start 2P"'); txt(g, '0xDEAD', 0, hy + 44, 8, '#fff', '"Press Start 2P"'); }
      else { txt(g, ':(', D * 2, hy + 42, 26, '#fff', 'Arial'); const pc = Math.floor(o.t / 900) % 100; txt(g, pc + '% COMPLETE', 0, hy + 56, 5, '#fff', '"Press Start 2P"'); }
      box(g, -14, hy + 70, 28, 8, 2, '#bfb8a3'); dot(g, 34, hy + 64, 2.5, '#3cff6e');
    },
    aura(g, o) { const y = o.hy - 46, x = -o.dir * 58, b = Math.sin(o.t / 500) * 3; box(g, x - 40, y + b, 80, 30, 4, '#f3f3f3'); box(g, x - 40, y + b, 80, 9, 4, '#0a5fd8'); txt(g, 'RESTART NOW?', x, y + 21 + b, 5.5, '#111', '"Press Start 2P"'); },
    hand(g, o) {
      g.save(); g.translate(o.x, o.y); const s = o.s * (o.front ? 1.25 : 1);
      if (o.front) { g.scale(o.dir * s, s); g.rotate(-.3); poly(g, [[-6, -18], [-6, 14], [2, 6], [8, 20], [13, 18], [7, 4], [17, 4]], '#fff'); g.strokeStyle = '#111'; g.lineWidth = 2; g.stroke(); }
      else { g.scale(s, s); g.rotate(Math.floor(o.t / 600) * PI / 2); poly(g, [[-12, -16], [12, -16], [0, 0]], '#fff'); poly(g, [[-12, 16], [12, 16], [0, 0]], '#fff'); g.strokeStyle = '#111'; g.lineWidth = 2; g.strokeRect(-12, -18, 24, 2); g.strokeRect(-12, 16, 24, 2); poly(g, [[-5, 12], [5, 12], [0, 4]], '#e3b04b'); }
      g.restore();
    },
    moves: [['FORCED UPDATE', 'freeze', 'update'], ['BLUE SCREEN OF DEATH', 'bsod'], ['CTRL + ALT + DEL', 'drop', 'keys']],
    quips: ['HAVE YOU TRIED TURNING IT OFF?', 'UPDATING 1 OF 349', 'IT LOOKS LIKE YOU ARE LOSING', 'NOT RESPONDING'],
    dance: 'THE REBOOT'
  };

  /* Meta: the metaverse avatar with no legs (legs "coming soon"), a giant headset with painted-on eyes, thumbs-up hands */
  C.META = {
    nick: 'No Legs', c: '#1877f2', d: '#0a2f7a', build: { body: 'pill', arm: .95, armS: 'bands', leg: .9, foot: 'round', legs: 'none' },
    torso(g, o) {
      const y = o.y0; box(g, -46, -206 + y, 92, 124, 40, '#1877f2'); box(g, -30, -124 + y, 60, 26, 10, '#0f5fcc');
      line(g, [[-10, -200 + y], [-12, -168 + y]], '#fff', 2); line(g, [[10, -200 + y], [12, -168 + y]], '#fff', 2);
      g.save(); g.setLineDash([5, 6]); line(g, [[-22, -84 + y], [-26, 0]], '#ffffff70', 3); line(g, [[22, -84 + y], [26, 0]], '#ffffff70', 3); g.restore();
      txt(g, 'LEGS', 0, -40, 9, '#ffffffaa', '"Press Start 2P"'); txt(g, 'COMING SOON', 0, -26, 6, '#ffffffaa', '"Press Start 2P"');
      g.save(); g.globalAlpha = .7; ell(g, 0, -86 + y, 34, 7, 0, '#7fd3ff'); g.restore();
    },
    plateY: -176,
    head(g, o) {
      const hy = o.hy; box(g, -34, hy + 2, 68, 64, 30, '#ffd9b8'); box(g, -42, hy + 8, 84, 36, 14, '#2a2d33'); box(g, -36, hy + 13, 72, 26, 10, '#0b0d12');
      if (o.hurt) { txt(g, 'NO SIGNAL', 0, hy + 30, 6, '#ff3b5c', '"Press Start 2P"'); }
      else eyes(g, o, o.dir * 4, hy + 26, 9, 15, { iris: '#1877f2', white: '#dff1ff' });
      line(g, [[-44, hy + 18], [-40, hy + 4], [40, hy + 4], [44, hy + 18]], '#2a2d33', 6); mouth(g, o, o.dir * 3, hy + 52, 24, 'grin');
    },
    hand(g, o) {
      const r = (o.front ? 20 : 16) * o.s; g.save(); g.translate(o.x, o.y); g.scale(o.dir, 1); box(g, -r * .8, -r * .7, r * 1.6, r * 1.5, r * .5, '#fff'); box(g, -r * .3, -r * 1.7, r * .65, r * 1.2, r * .3, '#fff'); g.strokeStyle = '#ccd'; g.lineWidth = 2;
      for (let i = 0; i < 3; i++) { g.beginPath(); g.moveTo(r * .1, -r * .2 + i * r * .4); g.lineTo(r * .8, -r * .2 + i * r * .4); g.stroke(); } g.restore();
    },
    moves: [['LEGS UPDATE', 'legs'], ['DOOMSCROLL', 'hypno', 'feed'], ['THE PIVOT', 'spin']],
    quips: ['LEGS SHIP NEXT QUARTER', 'I PIVOTED TWICE TODAY', 'POKE.', 'WE SPENT 40 BILLION ON THIS'],
    dance: 'THE FLOATING WAVE'
  };

  /* Alphabet: a magnifying glass for a head with one giant magnified eyeball, a search bar body, map pins for fists */
  C.GOOGL = {
    nick: 'Killed By', c: '#ffffff', d: '#5f6368', build: { body: 'barrel', arm: .9, leg: .9, foot: 'round' },
    torso(g, o) {
      const y = o.y0; box(g, -46, -204 + y, 92, 126, 30, '#fafafa'); const cols = ['#4285f4', '#ea4335', '#fbbc04', '#34a853'];
      cols.forEach((k, i) => box(g, -46 + i * 23, -86 + y, 23, 8, 0, k));
      box(g, -40, -128 + y, 80, 22, 11, '#fff'); g.strokeStyle = '#dadce0'; g.lineWidth = 2; rr(g, -40, -128 + y, 80, 22, 11); g.stroke();
      const q = ['how 2 win', 'am i losing', 'buy dip?', 'ko meaning'][Math.floor(o.t / 2200) % 4]; txt(g, q + (Math.floor(o.t / 400) % 2 ? '|' : ''), -32, -113 + y, 6, '#333', '"Press Start 2P"', 'left');
    },
    plateY: -172,
    head(g, o) {
      const hy = o.hy, cx_ = o.dir * 4, cy = hy + 22; line(g, [[cx_ + o.dir * 6, cy + 34], [cx_ + o.dir * 2, cy + 52]], '#3c4043', 12);
      dot(g, cx_, cy, 40, '#5f6368'); const gr = g.createRadialGradient(cx_ - 10, cy - 10, 4, cx_, cy, 34); gr.addColorStop(0, '#ffffff'); gr.addColorStop(1, '#cfe6ff'); g.fillStyle = gr; g.beginPath(); g.arc(cx_, cy, 33, 0, TAU); g.fill();
      if (o.hurt) { g.strokeStyle = '#ea4335'; g.lineWidth = 1.5; for (let i = 0; i < 6; i++) { const a = i; g.beginPath(); g.moveTo(cx_ + Math.cos(a) * 30, cy + Math.sin(a) * 30); g.lineTo(cx_ + Math.cos(a) * 18, cy + Math.sin(a + .3) * 16); g.stroke(); } }
      const px = cx_ + o.dir * 10; dot(g, px, cy, 17, o.hurt ? '#ea4335' : '#4285f4'); dot(g, px + o.dir * 2, cy, 9, '#111'); dot(g, px - 4, cy - 6, 4, '#fff');
      g.save(); g.globalAlpha = .45; ell(g, cx_ - 16, cy - 16, 7, 12, -.7, '#fff'); g.restore();
    },
    hand(g, o) { const r = (o.front ? 19 : 15) * o.s; g.fillStyle = '#ea4335'; g.beginPath(); g.arc(o.x, o.y - r * .3, r, PI * .85, PI * .15); g.lineTo(o.x + o.dir * r * .2, o.y + r * 1.3); g.closePath(); g.fill(); dot(g, o.x, o.y - r * .3, r * .38, '#7a1a12'); },
    moves: [['KILLED BY GOOGLE', 'drop', 'tombstone'], ['CAPTCHA CAGE', 'trap', 'captcha'], ["I'M FEELING LUCKY", 'throw', 'dice']],
    quips: ['DID YOU MEAN: LOSER?', 'I ALSO KILLED YOUR FAVORITE APP', 'SELECT ALL SQUARES WITH PAIN', 'SPONSORED RESULT: YOUR LOSS'],
    dance: 'THE CRAWLER'
  };

  /* Amazon: a walking cardboard box (THIS SIDE UP, upside down), eyes peeking out of its flaps, a drone carrying its head */
  C.AMZN = {
    nick: 'Left At Door', c: '#c8955a', d: '#7a5530', build: { body: 'crate', arm: 1.15, armS: 'bands', leg: 1.1, foot: 'boot' },
    torso(g, o) {
      const y = o.y0; box(g, -52, -204 + y, 104, 126, 3, '#c8955a'); g.fillStyle = '#e9c48f'; g.fillRect(-7, -204 + y, 14, 126);
      g.save(); g.translate(30, -110 + y); g.rotate(PI); txt(g, '↑↑', 0, 0, 16, '#2b1b0a'); g.restore(); txt(g, 'THIS SIDE UP', 26, -86 + y, 5, '#2b1b0a', '"Press Start 2P"');
      g.save(); g.translate(-30, -110 + y); g.rotate(-.2); g.strokeStyle = '#d22'; g.lineWidth = 2; g.strokeRect(-20, -9, 40, 16); txt(g, 'FRAGILE', 0, 3, 6, '#d22', '"Press Start 2P"'); g.restore();
    },
    plateY: -166,
    head(g, o) {
      const hy = o.hy + 6, t = tsec(o), fl = Math.sin(t * 6) * .25;
      box(g, -38, hy + 12, 76, 50, 2, '#b98549'); box(g, -36, hy + 12, 72, 12, 1, '#2b1b0a');
      for (const s of [-1, 1]) { g.save(); g.translate(s * 38, hy + 12); g.rotate(s * (.6 + fl)); box(g, s > 0 ? -38 : 0, -6, 38, 8, 1, '#c8955a'); g.restore(); }
      if (o.hurt) { txt(g, 'x  x', 0, hy + 22, 10, '#ffd60a', '"Press Start 2P"'); } else for (const s of [-1, 1]) { dot(g, o.dir * 3 + s * 12, hy + 18, 4.5, '#ffd60a'); dot(g, o.dir * 5 + s * 12, hy + 18, 2, '#111'); }
      box(g, -20, hy + 34, 40, 18, 2, '#fff'); for (let i = 0; i < 7; i++) { g.fillStyle = '#111'; g.fillRect(-16 + i * 5, hy + 37, i % 2 ? 1 : 2.5, 10); }
      /* the drone that carries its head around */
      const dy = hy - 46 + Math.sin(t * 4) * 3; line(g, [[0, dy + 8], [0, hy + 12]], '#555', 1.5); box(g, -22, dy, 44, 10, 4, '#333');
      for (const s of [-1, 1]) { line(g, [[s * 22, dy + 2], [s * 30, dy - 4]], '#333', 3); g.save(); g.globalAlpha = .6; ell(g, s * 30, dy - 6, 14 * Math.abs(Math.sin(t * 40 + s)), 2.5, 0, '#ccc'); g.restore(); }
    },
    hand(g, o) { const r = (o.front ? 21 : 17) * o.s; g.save(); g.globalAlpha = .85; dot(g, o.x, o.y, r, '#dff3ff'); g.restore(); for (let i = 0; i < 6; i++) { const a = i / 6 * TAU + .3; ring(g, o.x + Math.cos(a) * r * .55, o.y + Math.sin(a) * r * .55, r * .2, '#a9cde0', 1.5); } ring(g, o.x, o.y, r * .2, '#a9cde0', 1.5); },
    moves: [['DRONE DROP', 'drop', 'parcel'], ['RETURN TO SENDER', 'trap', 'box'], ['PACKING PEANUT STORM', 'rain', 'peanut']],
    quips: ['YOUR LOSS ARRIVES TOMORROW', 'LEFT AT YOUR DOOR. IN PIECES', 'CUSTOMERS WHO LOST ALSO LOST', 'SIGNATURE REQUIRED: YOUR FACE'],
    dance: 'THE CONVEYOR'
  };

  /* Strategy: a giant orange coin head with permanent laser eyes, a vault body that says NEVER SELL, diamond hands */
  C.MSTR = {
    nick: 'Laser Eyes', c: '#f7931a', d: '#4a2500', build: { body: 'barrel', arm: 1.3, armS: 'piston', leg: 1.2, foot: 'boot', glove: 1.15 },
    torso(g, o) {
      const y = o.y0; box(g, -50, -204 + y, 100, 128, 12, '#5c626e'); box(g, -44, -198 + y, 88, 116, 8, '#727a88');
      dot(g, o.dir * 14, -116 + y, 18, '#4a505c'); ring(g, o.dir * 14, -116 + y, 18, '#c9ced6', 3); g.save(); g.translate(o.dir * 14, -116 + y); g.rotate(o.t / 900); for (let i = 0; i < 4; i++) { g.rotate(PI / 2); line(g, [[0, 0], [14, 0]], '#c9ced6', 3); } g.restore();
      txt(g, 'NEVER SELL', -o.dir * 18, -86 + y, 6, '#ffd23f', '"Press Start 2P"');
      for (const s of [-1, 1]) { g.save(); g.setLineDash([7, 4]); line(g, [[-50, s > 0 ? -196 + y : -90 + y], [50, s > 0 ? -90 + y : -196 + y]], '#b9bcc4', 4, 'butt'); g.restore(); }
    },
    plateY: -172,
    head(g, o) {
      const hy = o.hy, cy = hy + 28, t = tsec(o); dot(g, 0, cy, 40, '#f7931a'); ring(g, 0, cy, 35, '#c96f00', 3); g.save(); g.globalAlpha = .35; txt(g, '₿', -o.dir * 14, cy + 14, 38, '#fff', 'Arial'); g.restore();
      for (const s of [-1, 1]) { const ex = o.dir * 8 + s * 13, ey = cy - 4; dot(g, ex, ey, 8, '#fff'); dot(g, ex + o.dir * 2, ey, 5, '#e0002a'); }
      if (!o.hurt) { const fl = .6 + .4 * Math.sin(t * 30); g.save(); g.globalAlpha = fl * .7; for (const s of [-1, 1]) { const ex = o.dir * 10 + s * 13, ey = cy - 4; line(g, [[ex, ey], [ex + o.dir * 130, ey - 50 + s * 6]], '#ff1a1a', 4); line(g, [[ex, ey], [ex + o.dir * 130, ey - 50 + s * 6]], '#ffb3b3', 1.5); } g.restore(); }
      else { txt(g, 'LIQUIDATED', 0, cy + 30, 6, '#fff', '"Press Start 2P"'); }
      mouth(g, o, o.dir * 6, cy + 20, 18, 'grin');
    },
    hand(g, o) { const s = (o.front ? 1.45 : 1.1) * o.s; g.save(); g.translate(o.x, o.y); g.scale(s, s); PROPS.diamond(g, 1); g.restore(); g.save(); g.globalAlpha = .8; dot(g, o.x + 6, o.y - 8, 2, '#fff'); g.restore(); },
    moves: [['LASER EYES', 'eyes'], ['BUY THE TOP', 'topple', 'coin'], ['DIAMOND HANDS', 'flurry', 'diamond']],
    quips: ['I BOUGHT MORE. JUST NOW', 'LEVERAGE IS MY CARDIO', 'MY CONVERTIBLE NOTES HAVE NOTES', 'NEVER SELLING. NOT EVEN YOU'],
    dance: 'THE HODL FLEX'
  };

  /* Sandisk: an SD card body with a USB plug head that flips over because it never goes in the right way first */
  C.SNDK = {
    nick: 'Wrong Way Up', c: '#e2231a', d: '#5e0905', build: { body: 'notch', arm: .9, armS: 'piston', leg: .95, foot: 'boot' },
    torso(g, o) {
      const y = o.y0, D = o.dir; g.fillStyle = '#1c1c1e'; g.beginPath(); g.moveTo(-48, -180 + y); g.lineTo(-48, -78 + y); g.lineTo(48, -78 + y); g.lineTo(48, -204 + y); g.lineTo(-24, -204 + y); g.closePath(); g.fill();
      box(g, -40, -196 + y, 80, 50, 4, '#e2231a'); txt(g, '128GB', 0, -100 + y, 10, '#fff'); for (let i = 0; i < 8; i++) box(g, -42 + i * 11, -92 + y, 7, 12, 1, '#ffd23f');
      box(g, D * 48 - 4, -170 + y, 8, 26, 2, '#555'); box(g, D * 48 - 5, -168 + y, 10, 10, 2, '#fff'); txt(g, 'LOCK', D * 38, -136 + y, 5, '#aaa', '"Press Start 2P"');
    },
    plateY: -176,
    head(g, o) {
      const hy = o.hy, t = tsec(o), ph = t % 4, flip = ph > 3.3 ? Math.min(1, (ph - 3.3) / .3) : 0, wrong = Math.floor(t / 4) % 3 !== 2;
      g.save(); g.translate(0, hy + 32); g.rotate((wrong ? 1 : 0) * PI * (ph < 3.3 ? 0 : flip) + (wrong ? 0 : 0)); g.scale(1, Math.floor(t / 4) % 2 ? -1 : 1);
      box(g, -34, 6, 68, 28, 4, '#1c1c1e'); box(g, -30, -32, 60, 40, 3, '#c9ced6'); box(g, -26, -28, 52, 14, 2, '#e9ecf0');
      if (o.hurt) { txt(g, 'X  X', 0, -6, 10, '#ff3b5c', '"Press Start 2P"'); }
      else for (const s of [-1, 1]) { box(g, s * 12 - 6, -12, 12, 9, 1, '#111'); dot(g, s * 12 + o.dir * 2, -8, 2.5, '#fff'); }
      g.restore(); txt(g, '?', o.dir * 40, hy + 4 + Math.sin(t * 3) * 3, 18, '#ffd60a');
    },
    hand(g, o) { const s = (o.front ? 1.35 : 1.05) * o.s; g.save(); g.translate(o.x, o.y); g.scale(s, s); g.rotate(o.dir * .2); PROPS.sd(g, 1); g.restore(); },
    moves: [['WRONG WAY UP', 'flip'], ['FORMAT C:', 'erase'], ['MEMORY LEAK', 'swarm', 'sd']],
    quips: ['FLIP ME. NO, THE OTHER WAY', 'I NEVER FORGET A LOSS', 'YOUR DRIVE IS FULL', 'EJECT BEFORE REMOVING'],
    dance: 'THE DEFRAG'
  };

  /* SpaceX: a steel rocket in heat tiles, a tiny alien waving from the porthole, chopstick arms, rocket boots */
  C.SPCX = {
    nick: 'Rapid Unscheduled', c: '#d9dee6', d: '#5b6577', build: { body: 'slim', arm: .85, armS: 'bands', leg: .9, foot: 'thruster' },
    torso(g, o) {
      const y = o.y0, D = o.dir, gr = g.createLinearGradient(-40, 0, 40, 0); gr.addColorStop(0, '#9aa3b3'); gr.addColorStop(.4, '#eef1f5'); gr.addColorStop(1, '#8a93a3');
      g.fillStyle = gr; rr(g, -38, -206 + y, 76, 130, 10); g.fill();
      g.save(); g.beginPath(); rr(g, -38, -206 + y, 76, 130, 10); g.clip(); for (let i = 0; i < 9; i++)for (let j = 0; j < 4; j++) { const x = -D * 38 + (D > 0 ? 0 : -36) + j * 9 + (i % 2) * 4, yy = -206 + y + i * 15; box(g, x, yy, 8, 13, 2, '#1d1f24'); } g.restore();
      for (const s of [-1, 1]) poly(g, [[s * 38, -200 + y], [s * 54, -188 + y], [s * 54, -164 + y], [s * 38, -168 + y]], '#7a8396');
    },
    plateY: -150,
    head(g, o) {
      const hy = o.hy, t = tsec(o); g.fillStyle = '#e2e6ec'; g.beginPath(); g.moveTo(-36, hy + 64); g.lineTo(-36, hy + 26); g.quadraticCurveTo(-32, hy - 22, 0, hy - 40); g.quadraticCurveTo(32, hy - 22, 36, hy + 26); g.lineTo(36, hy + 64); g.closePath(); g.fill();
      dot(g, o.dir * 4, hy + 22, 19, '#6b7588'); dot(g, o.dir * 4, hy + 22, 15, '#0b1b3a');
      if (o.hurt) { txt(g, '!', o.dir * 4, hy + 30, 20, '#ff3b5c'); }
      else { dot(g, o.dir * 4, hy + 26, 8, '#5ddc6e'); dot(g, o.dir * 2, hy + 23, 2.5, '#fff'); dot(g, o.dir * 8, hy + 23, 2.5, '#fff'); dot(g, o.dir * 2, hy + 23, 1.2, '#000'); dot(g, o.dir * 8, hy + 23, 1.2, '#000'); const w = Math.sin(t * 8) * 4; line(g, [[o.dir * 12, hy + 28], [o.dir * 16 + w, hy + 18]], '#5ddc6e', 3); }
      ring(g, o.dir * 4, hy + 22, 17, '#c9ced6', 3); for (const s of [-1, 1]) poly(g, [[s * 30, hy + 4], [s * 48, hy - 6], [s * 46, hy + 16], [s * 32, hy + 18]], '#5b6577');
      g.save(); g.globalAlpha = .5 + .5 * Math.sin(t * 6); dot(g, 0, hy - 38, 4, '#ff3b5c'); g.restore();
    },
    hand(g, o) { const r = (o.front ? 22 : 17) * o.s, op = o.front ? .35 + o.p * .2 : .25; for (const s of [-1, 1]) { g.save(); g.translate(o.x - o.dir * r * .4, o.y); g.rotate(o.dir * s * op); box(g, -4 + (o.dir > 0 ? 0 : -r * 1.8), -4 + s * 5 - 3, r * 1.8, 8, 3, '#7a8396'); g.restore(); } dot(g, o.x - o.dir * r * .4, o.y, r * .45, '#5b6577'); },
    moves: [['RAPID UNSCHEDULED DISASSEMBLY', 'explode'], ['CHOPSTICK CATCH', 'grab', 'chopsticks'], ['MAX Q', 'rocket']],
    quips: ['T-MINUS ONE PUNCH', 'THAT WAS A SUCCESSFUL TEST', 'EXCITING GUARANTEED', 'NEXT STOP: MARS. YOU STAY'],
    dance: 'THE LIFTOFF'
  };

  /* Oracle: a database cylinder in a judge's powdered wig, a briefcase body unrolling a 900-page licence, gavel fists */
  C.ORCL = {
    nick: 'The Audit', c: '#c74634', d: '#4a120c', build: { body: 'barrel', arm: 1.1, armS: 'bands', leg: 1.1, foot: 'boot' },
    torso(g, o) {
      const y = o.y0; box(g, -50, -200 + y, 100, 120, 10, '#6b3a1e'); box(g, -50, -150 + y, 100, 6, 2, '#4a2612'); box(g, -18, -212 + y, 36, 14, 5, '#4a2612');
      for (const s of [-1, 1]) box(g, s * 28 - 6, -154 + y, 12, 14, 2, '#d4af37');
      const sx = -o.dir * 40; box(g, sx - 12, -130 + y, 24, 14, 6, '#f4ecd6'); g.fillStyle = '#fbf5e4'; g.fillRect(sx - 10, -122 + y, 20, 122 - y);
      for (let i = 0; i < 9; i++) { g.fillStyle = '#c9bfa6'; g.fillRect(sx - 7, -114 + y + i * 12, 14, 2); }
      txt(g, 'TERMS', sx, -2, 5, '#c74634', '"Press Start 2P"');
    },
    plateY: -140,
    head(g, o) {
      const hy = o.hy; for (let i = 0; i < 3; i++) { const yy = hy + 10 + i * 17; box(g, -34, yy, 68, 17, 3, i % 2 ? '#a8382a' : '#c74634'); ell(g, 0, yy, 34, 7, 0, '#e8705f'); }
      for (let i = 0; i < 6; i++) for (const s of [-1, 1]) dot(g, s * (34 + (i % 2) * 6), hy + 8 + i * 10, 8, '#f6f4ee');
      for (let i = -3; i <= 3; i++) dot(g, i * 11, hy - 2 - (3 - Math.abs(i)) * 2, 10, '#f6f4ee');
      box(g, -27, hy + 19, 54, 40, 7, '#f4ecd6'); box(g, -27, hy + 19, 54, 4, 2, '#c9bfa6');
      if (o.hurt) eyes(g, o, o.dir * 3, hy + 30, 7, 11); else { for (const s of [-1, 1]) { line(g, [[o.dir * 3 + s * 11 - 7, hy + 30], [o.dir * 3 + s * 11 + 7, hy + 30]], '#111', 4); txt(g, '$', o.dir * 3 + s * 11, hy + 26, 9, '#ffd23f'); } }
      mouth(g, o, o.dir * 3, hy + 48, 18, 'smirk');
    },
    hand(g, o) { const s = (o.front ? .5 : .38) * o.s; g.save(); g.translate(o.x, o.y); g.scale(s, s); g.rotate(-o.dir * (1.2 + o.p * .5)); PROPS.gavel(g, 1); g.restore(); },
    moves: [['LICENSE AUDIT', 'swarm', 'invoice'], ['SEE YOU IN COURT', 'swing', 'gavel'], ['VENDOR LOCK-IN', 'lasso', 'chain']],
    quips: ['THAT PUNCH NEEDS A LICENSE', 'YOU ARE OUT OF COMPLIANCE', 'PER CORE. PER PUNCH', 'MY LAWYERS HAVE LAWYERS'],
    dance: 'THE INVOICE'
  };

  /* Bloom Energy: a sunflower in sunglasses on top of a fuel-cell power cabinet that puffs out little hearts */
  C.BE = {
    nick: 'Flower Power', c: '#3fd0a8', d: '#0d5c47', build: { body: 'pear', arm: .8, armS: 'vine', leg: .85, legS: 'vine', foot: 'round' },
    torso(g, o) {
      const y = o.y0; box(g, -46, -200 + y, 92, 122, 6, '#d7dde3'); for (let i = 0; i < 7; i++) box(g, -38, -120 + y + i * 6, 76, 3, 1, '#9aa3ad');
      box(g, -o.dir * 40 - 8, -232 + y, 16, 34, 2, '#9aa3ad'); const t = tsec(o);
      for (let i = 0; i < 3; i++) { const ph = (t * .6 + i / 3) % 1; g.save(); g.globalAlpha = 1 - ph; txt(g, '♥', -o.dir * 40 + Math.sin(ph * 6 + i) * 8, -236 + y - ph * 60, 14, '#ff7ab8', 'Arial'); g.restore(); }
      box(g, -40, -94 + y, 80, 10, 2, '#3fd0a8');
    },
    plateY: -190,
    head(g, o) {
      const hy = o.hy, cy = hy + 28, t = tsec(o); for (let i = 0; i < 12; i++) { const a = i / 12 * TAU + Math.sin(t) * .1; ell(g, Math.cos(a) * 38, cy + Math.sin(a) * 38, 10, 20, a + PI / 2, i % 2 ? '#ffd60a' : '#ffc300'); }
      dot(g, 0, cy, 30, '#7a4a1e'); for (let i = 0; i < 14; i++) { const a = i * 2.4, r = 5 + (i % 5) * 4.5; dot(g, Math.cos(a) * r, cy + Math.sin(a) * r, 1.8, '#5a3414'); }
      if (o.hurt) eyes(g, o, o.dir * 3, cy - 4, 7, 11); else { box(g, -26 + o.dir * 3, cy - 12, 52, 14, 5, '#111'); box(g, -24 + o.dir * 3, cy - 10, 20, 9, 4, '#2c3e50'); box(g, 4 + o.dir * 3, cy - 10, 20, 9, 4, '#2c3e50'); }
      mouth(g, o, o.dir * 3, cy + 14, 20, 'grin');
    },
    hand(g, o) { const r = (o.front ? 20 : 16) * o.s; ell(g, o.x, o.y, r, r * .6, o.dir * -.5, '#2fae6e'); line(g, [[o.x - o.dir * r * .9, o.y + r * .4], [o.x + o.dir * r * .9, o.y - r * .4]], '#1c7a48', 2); },
    moves: [['PHOTOSYNTHESIS', 'smite', 'sun'], ['ROOT BIND', 'lasso', 'vine'], ['BLOOM BURST', 'rain', 'petal']],
    quips: ['I RUN ON SUNSHINE AND SPITE', 'CLEAN ENERGY, DIRTY FIGHTING', 'YOU ARE NOT EVEN ORGANIC', 'POLLEN COUNT: HIGH'],
    dance: 'THE PHOTOSYNTHESIS'
  };

  /* SK Hynix: a wobbly tower of memory layers, a tiny dizzy head balancing three more layers, soldering-iron hands */
  C.SKHY = {
    nick: 'The Tower', c: '#f47725', d: '#6e2a05', build: { body: 'stack', arm: 1, armS: 'piston', leg: 1, foot: 'boot' },
    torso(g, o) { const y = o.y0, t = tsec(o); for (let i = 0; i < 8; i++) { const w = Math.sin(t * 2.2 + i * .7) * (i * 1.2); box(g, -48 + w, -92 + y - i * 15.5, 96, 13, 2, i % 2 ? '#c85a12' : '#f47725'); for (let k = 0; k < 6; k++) dot(g, -40 + w + k * 16, -86 + y - i * 15.5, 1.5, '#ffd23f'); } },
    plateY: -160,
    head(g, o) {
      const hy = o.hy + 12, t = tsec(o), w = Math.sin(t * 2.2 + 6) * 10; g.save(); g.translate(w, 0); box(g, -26, hy + 8, 52, 44, 10, '#f47725');
      if (o.hurt) eyes(g, o, 0, hy + 28, 7, 10); else for (const s of [-1, 1]) { ring(g, s * 10, hy + 28, 7, '#fff', 3); g.strokeStyle = '#111'; g.lineWidth = 2; g.beginPath(); for (let k = 0; k < 14; k++) { const a = k * .7 + t * 6 * s, r = k * .5; g.lineTo(s * 10 + Math.cos(a) * r, hy + 28 + Math.sin(a) * r); } g.stroke(); }
      mouth(g, o, 0, hy + 44, 14, 'o'); dot(g, 24, hy + 14 + ((t * 40) % 20), 3, '#7fd3ff');
      for (let i = 0; i < 3; i++) { const ww = Math.sin(t * 3 + i) * (6 + i * 5); box(g, -30 + ww, hy - 2 - i * 12, 60, 10, 2, i % 2 ? '#c85a12' : '#e31837'); } g.restore();
    },
    hand(g, o) { g.save(); g.translate(o.x, o.y); g.rotate(o.dir > 0 ? 0 : PI); const s = (o.front ? 1.2 : .95) * o.s; g.scale(s, s); box(g, -18, -8, 22, 16, 5, '#2a2a2a'); box(g, 4, -3, 22, 6, 2, '#b9bec6'); dot(g, 27, 0, 3.5, '#ff6a2b'); g.save(); g.globalAlpha = .4 + .3 * Math.sin(o.t / 80); dot(g, 27, 0, 7, '#ffb020'); g.restore(); g.restore(); },
    moves: [['STACK OVERFLOW', 'topple', 'stack'], ['THROUGH-SILICON VIA', 'burrow'], ['HBM HAYMAKER', 'slam']],
    quips: ['TWELVE HIGH AND WOBBLING', 'DO NOT BUMP THE TABLE', 'I AM MOSTLY LAYERS', 'STACKED AND DANGEROUS'],
    dance: 'THE JENGA'
  };

  /* AMD: a CPU head with a beard of bent pins and angry brows, a tower cooler bigger than its head, fists on fire */
  C.AMD = {
    nick: 'Bent Pins', c: '#ed1c24', d: '#1a1a1a', build: { body: 'vtaper', arm: 1.1, armS: 'piston', leg: 1.05, foot: 'boot' },
    back(g, o) {
      const y = o.y0, bx = -o.dir * 56, t = tsec(o); box(g, bx - 26, -250 + y, 52, 110, 4, '#3a3d44'); for (let i = 0; i < 16; i++) box(g, bx - 24, -246 + y + i * 6.5, 48, 3, 1, '#9aa3ad');
      dot(g, bx, -195 + y, 22, '#222'); g.save(); g.translate(bx, -195 + y); g.rotate(t * 18); for (let i = 0; i < 7; i++) { g.rotate(TAU / 7); ell(g, 11, 0, 11, 4, .5, '#e9334a'); } g.restore();
    },
    head(g, o) {
      const hy = o.hy + 4; box(g, -40, hy, 80, 66, 4, '#1f6b3a'); box(g, -32, hy + 6, 64, 46, 4, '#c9ced6'); box(g, -32, hy + 6, 64, 6, 2, '#e5e8ec');
      eyes(g, o, o.dir * 4, hy + 28, 8, 13, { brow: 1.4, browC: '#111', iris: '#ed1c24' }); mouth(g, o, o.dir * 4, hy + 44, 16, 'flat');
      for (let i = 0; i < 13; i++) { const x = -30 + i * 5, k = Math.sin(i * 2.7) * 6; line(g, [[x, hy + 64], [x + k, hy + 76], [x + k * .4 + (i % 3 - 1) * 4, hy + 86 + (i % 4) * 2]], '#d4af37', 2); }
    },
    torso(g, o) { const y = o.y0; poly(g, [[-58, -196 + y], [58, -196 + y], [38, -78 + y], [-38, -78 + y]], '#ed1c24'); poly(g, [[-58, -196 + y], [58, -196 + y], [52, -184 + y], [-52, -184 + y]], '#ff5a5f'); txt(g, '96 CORES', 0, -92 + y, 7, '#1a1a1a', '"Press Start 2P"'); },
    plateY: -164,
    hand(g, o) { glove(g, o, '#1a1a1a', '#ed1c24'); const t = tsec(o), r = (o.front ? 21 : 17) * o.s; for (let i = 0; i < 3; i++) { const ph = (t * 3 + i / 3) % 1; g.save(); g.globalAlpha = 1 - ph; poly(g, [[o.x - 8 + i * 8 - 6, o.y - r * .6], [o.x - 8 + i * 8 + 6, o.y - r * .6], [o.x - 8 + i * 8, o.y - r - 14 - ph * 12]], i === 1 ? '#ffd60a' : '#ff6a2b'); g.restore(); } },
    moves: [['MORE CORES', 'clone'], ['THERMAL PASTE', 'throw', 'paste'], ['UNDERDOG UPPERCUT', 'launch']],
    quips: ['MORE CORES THAN YOU HAVE FANS', 'I RUN HOT. ON PURPOSE', 'STRAIGHTEN MY PINS, COWARD', 'UNDERDOG SINCE FOREVER'],
    dance: 'THE OVERCLOCK'
  };

  /* Coinbase: an exchange kiosk that goes down for maintenance whenever it gets busy, hard hat, traffic cones for fists */
  C.COIN = {
    nick: 'Down For Maintenance', c: '#0052ff', d: '#001d66', build: { body: 'box', arm: .95, leg: .95, foot: 'boot' },
    torso(g, o) {
      const y = o.y0; box(g, -48, -204 + y, 96, 126, 10, '#0052ff'); box(g, -38, -130 + y, 76, 34, 4, '#001233'); const busy = Math.floor(o.t / 1500) % 2;
      txt(g, busy ? 'DEGRADED' : 'TRADE NOW', 0, -114 + y, 7, busy ? '#ffb020' : '#3cff6e', '"Press Start 2P"'); txt(g, busy ? 'PERFORMANCE' : '24/7*', 0, -102 + y, 5, '#fff', '"Press Start 2P"');
      box(g, -20, -90 + y, 40, 5, 2, '#001d66');
    },
    plateY: -172,
    head(g, o) {
      const hy = o.hy, cy = hy + 30; dot(g, 0, cy, 34, '#e6eeff'); ring(g, 0, cy, 34, '#0052ff', 6); eyes(g, o, o.dir * 4, cy - 2, 7, 11, { iris: '#0052ff' }); mouth(g, o, o.dir * 4, cy + 16, 16, 'grin');
      g.fillStyle = '#ffd60a'; g.beginPath(); g.ellipse(0, cy - 26, 40, 22, 0, PI, 0); g.fill(); box(g, -48, cy - 28, 96, 8, 4, '#ffc300'); box(g, -4, cy - 48, 8, 20, 3, '#ffc300');
      if (o.hurt) { box(g, -50, cy - 6, 100, 16, 3, '#ff6a00'); txt(g, 'MAINTENANCE', 0, cy + 6, 6, '#fff', '"Press Start 2P"'); }
    },
    hand(g, o) { const r = (o.front ? 22 : 17) * o.s; g.save(); g.translate(o.x, o.y); g.rotate(o.dir > 0 ? PI / 2 : -PI / 2); poly(g, [[-r * .9, r * .7], [r * .9, r * .7], [r * .2, -r * 1.2], [-r * .2, -r * 1.2]], '#ff6a00'); box(g, -r * .55, -r * .2, r * 1.1, r * .3, 1, '#fff'); box(g, -r, r * .6, r * 2, r * .3, 2, '#e05a00'); g.restore(); },
    moves: [['LISTING PUMP', 'inflate'], ['DOWN FOR MAINTENANCE', 'trap', 'barrier'], ['GAS FEES', 'swarm', 'gascan']],
    quips: ['WE ARE AWARE OF THE ISSUE', 'YOUR FUNDS ARE SAFU-ISH', 'TRY AGAIN LATER', 'HIGH TRAFFIC. HIGH PUNCHES'],
    dance: 'THE LISTING'
  };

  /* Palantir: a hooded figure whose whole head is a seeing-stone eyeball, CCTV cameras for hands and shoulders */
  C.PLTR = {
    nick: 'The Watcher', c: '#2b2f3a', d: '#0d0f14', build: { body: 'slim', arm: .8, leg: .85, foot: 'round' },
    torso(g, o) {
      const y = o.y0; g.fillStyle = '#1b1e26'; g.beginPath(); g.moveTo(-34, -206 + y); g.lineTo(34, -206 + y); g.lineTo(58, -2); g.lineTo(-58, -2); g.closePath(); g.fill();
      g.fillStyle = '#2b2f3a'; g.beginPath(); g.moveTo(-10, -200 + y); g.lineTo(10, -200 + y); g.lineTo(18, -2); g.lineTo(-18, -2); g.closePath(); g.fill();
      for (const s of [-1, 1]) { const sx = s * 40, sy = -206 + y, sw = Math.sin(o.t / 700 + s) * .5; g.save(); g.translate(sx, sy); g.rotate(sw); PROPS.camera(g, .9); g.restore(); }
    },
    plateY: -160,
    head(g, o) {
      const hy = o.hy, cy = hy + 28, t = tsec(o); g.fillStyle = '#14161c'; g.beginPath(); g.moveTo(-46, hy + 70); g.quadraticCurveTo(-52, hy - 30, 0, hy - 30); g.quadraticCurveTo(52, hy - 30, 46, hy + 70); g.closePath(); g.fill();
      const gr = g.createRadialGradient(0, cy, 6, 0, cy, 40); gr.addColorStop(0, '#fff'); gr.addColorStop(.7, '#ffe9e9'); gr.addColorStop(1, '#d88'); g.fillStyle = gr; g.beginPath(); g.arc(0, cy, 32, 0, TAU); g.fill();
      g.strokeStyle = '#d33'; g.lineWidth = 1.2; for (let i = 0; i < 7; i++) { const a = i * .9 + 1; g.beginPath(); g.moveTo(Math.cos(a) * 32, cy + Math.sin(a) * 32); g.quadraticCurveTo(Math.cos(a + .2) * 20, cy + Math.sin(a + .2) * 22, Math.cos(a) * 14, cy + Math.sin(a) * 14); g.stroke(); }
      const lx = o.dir * 9 + Math.sin(t * .9) * 3; dot(g, lx, cy, 15, o.hurt ? '#ff3b5c' : '#7a2bd9'); dot(g, lx + o.dir * 2, cy, 8, '#000'); dot(g, lx - 3, cy - 5, 3, '#fff');
      if (Math.sin(t * .7) > .96 || o.hurt) box(g, -34, cy - 34, 68, 34, 8, '#14161c');
    },
    hand(g, o) { g.save(); g.translate(o.x, o.y); g.scale(o.dir * (o.front ? 1.2 : .95) * o.s, (o.front ? 1.2 : .95) * o.s); PROPS.camera(g, 1); g.restore(); },
    moves: [['PRECRIME', 'hypno', 'eye'], ['SURVEILLANCE STATE', 'swarm', 'camera'], ['DATA HARVEST', 'vacuum', 'packet']],
    quips: ['I SAW THAT PUNCH LAST TUESDAY', 'YOUR DATA SAYS YOU LOSE', 'SMILE. YOU ARE ON CAMERA', 'I KNOW YOUR STOP-LOSS'],
    dance: 'THE ORACLE'
  };

  /* Robinhood: a cocky outlaw in a feathered cap and mask, a sack of other people's coins, confetti poppers for hands */
  C.HOOD = {
    nick: 'The Outlaw', c: '#00c805', d: '#063d0a', build: { body: 'vtaper', arm: .85, leg: .85, foot: 'boot' },
    torso(g, o) {
      const y = o.y0; poly(g, [[-52, -200 + y], [52, -200 + y], [40, -78 + y], [-40, -78 + y]], '#1f8f23'); box(g, -44, -104 + y, 88, 10, 2, '#5a3414'); box(g, -8, -106 + y, 16, 14, 2, '#d4af37');
      ell(g, -o.dir * 40, -92 + y, 18, 20, 0, '#a8763e'); txt(g, '$', -o.dir * 40, -84 + y, 14, '#ffd23f');
      poly(g, [[-22, -200 + y], [22, -200 + y], [0, -176 + y]], '#0d5c11');
    },
    plateY: -164,
    aura(g, o) { const t = tsec(o); for (let i = 0; i < 8; i++) { const ph = (t * .4 + i / 8) % 1; g.save(); g.globalAlpha = 1 - ph; g.fillStyle = ['#ffd60a', '#ff3b8a', '#00e58f', '#7fd3ff'][i % 4]; g.fillRect(Math.sin(i * 7.3) * 70, -300 + ph * 300, 5, 8); g.restore(); } },
    head(g, o) {
      const hy = o.hy, D = o.dir; dot(g, 0, hy + 32, 32, '#7be37e'); box(g, -32, hy + 18, 64, 18, 8, '#063d0a'); eyes(g, o, D * 4, hy + 27, 6, 13, { iris: '#063d0a' }); mouth(g, o, D * 4, hy + 46, 18, 'smirk');
      g.fillStyle = '#00c805'; g.beginPath(); g.moveTo(-D * 40, hy + 14); g.quadraticCurveTo(-D * 10, hy - 30, D * 46, hy + 8); g.lineTo(D * 30, hy + 14); g.closePath(); g.fill();
      g.save(); g.translate(-D * 18, hy - 2); g.rotate(-D * .9 + Math.sin(o.t / 300) * .08); ell(g, -D * 6, -30, 7, 32, 0, '#ff3b5c'); line(g, [[0, 0], [-D * 6, -60]], '#a00', 2); g.restore();
    },
    hand(g, o) { const r = (o.front ? 20 : 16) * o.s; g.save(); g.translate(o.x, o.y); g.rotate(o.dir > 0 ? -.4 : PI + .4); poly(g, [[-r, -r * .5], [r * .8, -r * .8], [r * .8, r * .8], [-r, r * .5]], '#ffd60a'); for (let i = 0; i < 3; i++) box(g, -r * .6 + i * r * .5, -r * .6, r * .2, r * 1.2, 1, '#ff3b8a'); g.restore(); },
    moves: [['CONFETTI CANNON', 'confetti'], ['TRADING HALTED', 'drop', 'halt'], ['PAYMENT FOR ORDER FLOW', 'steal', 'coin']],
    quips: ['FREE TRADES, PAID PUNCHES', 'THE BUY BUTTON IS DISABLED', 'STEAL FROM THE RICH. AND YOU', 'CONFETTI IS BACK BABY'],
    dance: 'THE CONFETTI'
  };

  /* Netflix: a couch potato with a buffering TV head, a blanket, a popcorn bucket, remotes for fists, fuzzy slippers */
  C.NFLX = {
    nick: 'Still Watching?', c: '#e50914', d: '#141414', build: { body: 'barrel', arm: 1, armS: 'bands', leg: 1, foot: 'round' },
    torso(g, o) {
      const y = o.y0; g.fillStyle = '#8b0a10'; g.beginPath(); g.moveTo(-42, -200 + y); g.quadraticCurveTo(0, -210 + y, 42, -200 + y); g.quadraticCurveTo(76, -130 + y, 46, -78 + y); g.lineTo(-46, -78 + y); g.quadraticCurveTo(-76, -130 + y, -42, -200 + y); g.closePath(); g.fill();
      g.fillStyle = '#5a1e6e'; g.beginPath(); g.moveTo(-50, -196 + y); g.lineTo(-20, -200 + y); g.lineTo(-40, -70 + y); g.lineTo(-62, -100 + y); g.closePath(); g.fill(); for (let i = 0; i < 4; i++) box(g, -54 + i * 5, -170 + y + i * 22, 14, 4, 2, '#7d3c98');
      const px = o.dir * 34, py = -116 + y; poly(g, [[px - 14, py], [px + 14, py], [px + 10, py + 30], [px - 10, py + 30]], '#fff'); for (let i = 0; i < 3; i++) box(g, px - 12 + i * 9, py, 5, 30, 1, '#e50914'); for (const [x, yy] of [[-8, -4], [0, -8], [8, -4], [4, -1], [-4, -1]]) dot(g, px + x, py + yy, 5, '#fff8dc');
    },
    plateY: -176,
    head(g, o) {
      const hy = o.hy, t = tsec(o); line(g, [[-8, hy + 2], [-22, hy - 22]], '#888', 3); line(g, [[8, hy + 2], [22, hy - 22]], '#888', 3);
      box(g, -44, hy, 88, 64, 8, '#1a1a1a'); box(g, -38, hy + 6, 76, 50, 4, '#000');
      if (o.hurt) { txt(g, 'ARE YOU', 0, hy + 24, 6, '#fff', '"Press Start 2P"'); txt(g, 'STILL', 0, hy + 36, 6, '#fff', '"Press Start 2P"'); txt(g, 'WATCHING?', 0, hy + 48, 6, '#fff', '"Press Start 2P"'); }
      else { for (const s of [-1, 1]) { const ex = o.dir * 4 + s * 15, ey = hy + 28; for (let k = 0; k < 8; k++) { const a = k / 8 * TAU + t * 6; g.save(); g.globalAlpha = (k / 8); dot(g, ex + Math.cos(a) * 7, ey + Math.sin(a) * 7, 2, '#e50914'); g.restore(); } } box(g, -20 + o.dir * 4, hy + 44, 40, 4, 2, '#333'); box(g, -20 + o.dir * 4, hy + 44, 40 * ((t / 6) % 1), 4, 2, '#e50914'); }
    },
    foot(g, o) { ell(g, o.x + o.dir * 4, o.y - 8, 20, 10, 0, '#f7b6d2'); for (let i = 0; i < 5; i++) dot(g, o.x - 14 + i * 7, o.y - 15, 3.5, '#ffd1e6'); dot(g, o.x + o.dir * 16, o.y - 12, 2, '#111'); },
    hand(g, o) { const s = (o.front ? 1.2 : .95) * o.s; g.save(); g.translate(o.x, o.y); g.rotate(o.dir > 0 ? -.3 : PI + .3); g.scale(s, s); box(g, -20, -8, 40, 16, 5, '#222'); dot(g, 12, 0, 3.5, '#e50914'); for (let i = 0; i < 3; i++) dot(g, -12 + i * 7, 0, 2, '#aaa'); g.restore(); },
    moves: [['ARE YOU STILL WATCHING?', 'sleep'], ['SKIP INTRO', 'warp', 'skip'], ['POPCORN STORM', 'rain', 'popcorn']],
    quips: ['PASSWORD SHARING DETECTED', 'NEXT EPISODE IN 5', 'YOUR SHOW GOT CANCELLED', 'PRICE GOES UP AGAIN TOMORROW'],
    dance: 'THE COUCH SLIDE'
  };

  /* Circle: a perfectly round, perfectly bored stablecoin that refuses to move off $1.0000 */
  C.CRCL = {
    nick: 'Perfectly Stable', c: '#5fb8ff', d: '#123f6b', build: { body: 'pill', arm: .7, leg: .7, foot: 'round', glove: .7 },
    torso(g, o) { const cy = -140; dot(g, 0, cy, 64, '#5fb8ff'); ring(g, 0, cy, 58, '#ffffff80', 3); box(g, -40, cy + 4, 80, 22, 5, '#0b2340'); const v = o.hurt ? (Math.floor(o.t / 90) % 2 ? '$0.9998' : '$1.0001') : '$1.0000'; txt(g, v, 0, cy + 20, 8, o.hurt ? '#ff3b5c' : '#3cff6e', '"Press Start 2P"'); },
    plateY: -186,
    head(g, o) { const hy = o.hy + 8, cy = hy + 26; dot(g, 0, cy, 30, '#8ccfff'); for (const s of [-1, 1]) dot(g, o.dir * 4 + s * 11, cy - 2, 3.5, '#123f6b'); if (o.hurt) { mouth(g, o, o.dir * 4, cy + 13, 14, 'o'); for (const s of [-1, 1]) dot(g, s * 24, cy - 12 + (o.t / 6) % 20, 3, '#7fd3ff'); } else line(g, [[o.dir * 4 - 9, cy + 12], [o.dir * 4 + 9, cy + 12]], '#123f6b', 3); },
    hand(g, o) { dot(g, o.x, o.y, (o.front ? 15 : 12) * o.s, '#8ccfff'); ring(g, o.x, o.y, (o.front ? 15 : 12) * o.s, '#123f6b', 2); },
    moves: [['THE PEG ROLL', 'roll'], ['MINT A BILLION', 'swarm', 'dollar'], ['DEPEG PANIC', 'flail']],
    quips: ['ONE DOLLAR. ALWAYS. BORING', 'I DO NOT DO VOLATILITY', 'FULLY RESERVED. FULLY RESERVED', 'PEGGED. UNLIKE YOU'],
    dance: 'THE FLATLINE'
  };

  /* ANT: a giant brainy ant in round glasses with a second pair of arms hugging an enormous stack of paper (its context) */
  C.ANT = {
    nick: 'The Context Window', c: '#d97757', d: '#3d1d10', build: { body: 'pill', arm: .8, leg: .85, foot: 'round' },
    torso(g, o) {
      const y = o.y0; ell(g, 0, -170 + y, 38, 34, 0, '#c4673f'); ell(g, -o.dir * 8, -102 + y, 46, 36, 0, '#a85432'); for (let i = 0; i < 3; i++) line(g, [[-o.dir * 8 - 40, -112 + y + i * 12], [-o.dir * 8 + 40, -112 + y + i * 12]], '#8a3f22', 2);
      const sx = o.dir * 20, sy = -150 + y; for (let i = 0; i < 7; i++) box(g, sx - 22 + Math.sin(i * 2.3) * 3, sy - i * 7, 44, 6, 1, i % 2 ? '#f0eee6' : '#fff');
      for (const s of [-1, 1]) line(g, [[-o.dir * 4, -158 + y + s * 6], [sx - o.dir * 18, sy - 14 + s * 10], [sx - o.dir * 22, sy - 20 + s * 10]], '#3d1d10', 6);
    },
    plateY: -126,
    head(g, o) {
      const hy = o.hy, D = o.dir; for (const s of [-1, 1]) { g.strokeStyle = '#3d1d10'; g.lineWidth = 3; g.beginPath(); g.moveTo(s * 12, hy + 8); g.quadraticCurveTo(s * 22, hy - 30, s * 36 + Math.sin(o.t / 400 + s) * 4, hy - 26); g.stroke(); dot(g, s * 36 + Math.sin(o.t / 400 + s) * 4, hy - 26, 4, '#3d1d10'); }
      ell(g, 0, hy + 30, 36, 32, 0, '#d97757'); for (const s of [-1, 1]) { ring(g, D * 4 + s * 14, hy + 24, 11, '#3d1d10', 3); } line(g, [[D * 4 - 3, hy + 24], [D * 4 + 3, hy + 24]], '#3d1d10', 3);
      eyes(g, o, D * 4, hy + 24, 7, 14, { iris: '#3d1d10' });
      for (const s of [-1, 1]) { g.strokeStyle = '#3d1d10'; g.lineWidth = 4; g.beginPath(); g.moveTo(D * 6 + s * 8, hy + 50); g.quadraticCurveTo(D * 10 + s * 14, hy + 64, D * 4 + s * 4, hy + 66); g.stroke(); }
    },
    hand(g, o) { const r = (o.front ? 18 : 14) * o.s; dot(g, o.x, o.y, r * .7, '#3d1d10'); for (const s of [-1, 1]) line(g, [[o.x, o.y], [o.x + o.dir * r, o.y + s * r * .6], [o.x + o.dir * r * 1.4, o.y + s * r * .2]], '#3d1d10', 5); },
    moves: [['1M TOKEN CONTEXT', 'drop', 'papers'], ['ANT COLONY', 'swarm', 'ant'], ["I CAN'T HELP WITH THAT", 'shove', 'wall']],
    quips: ["LET ME THINK ABOUT THAT", "I'VE READ YOUR WHOLE CHART", 'GREAT QUESTION. ANYWAY, PUNCH', "YOU'RE ABSOLUTELY RIGHT. YOU LOST"],
    dance: 'THE CHAIN OF THOUGHT'
  };

  /* Micron: a tiny wafer-headed fighter in a headband with gigantic boxing gloves. Micron-sized, hits like a truck */
  C.MU = {
    nick: 'Micron-Sized', c: '#1a5fb4', d: '#0a2547', scale: .64, build: { body: 'box', arm: 1, leg: 1, foot: 'boot', glove: 1.7 },
    torso(g, o) { const y = o.y0; box(g, -44, -204 + y, 88, 126, 6, '#0d6b3a'); for (let i = 0; i < 4; i++) box(g, -36 + i * 19, -190 + y, 15, 50, 2, '#111'); for (let i = 0; i < 12; i++) box(g, -42 + i * 7, -88 + y, 5, 10, 1, '#d4af37'); },
    plateY: -134,
    head(g, o) { const hy = o.hy, cy = hy + 30; dot(g, 0, cy, 38, '#b8c4e6'); g.save(); g.beginPath(); g.arc(0, cy, 36, 0, TAU); g.clip(); g.strokeStyle = '#8fa1d6'; g.lineWidth = 1; for (let i = -4; i <= 4; i++) { g.beginPath(); g.moveTo(i * 9, cy - 40); g.lineTo(i * 9, cy + 40); g.moveTo(-40, cy + i * 9); g.lineTo(40, cy + i * 9); g.stroke(); } g.restore(); box(g, -38, cy - 22, 76, 10, 3, '#e0002a'); line(g, [[-o.dir * 38, cy - 17], [-o.dir * 52, cy - 8], [-o.dir * 50, cy + 2]], '#e0002a', 4); eyes(g, o, o.dir * 5, cy, 9, 13, { brow: 1.2 }); mouth(g, o, o.dir * 5, cy + 18, 14, 'flat'); },
    hand(g, o) { glove(g, o, '#e0002a', '#fff'); },
    moves: [['MICRON-SIZED', 'shrink'], ['DRAM SLAM', 'slam'], ['WAFER FRISBEE', 'throw', 'wafer']],
    quips: ['I AM SMALL. MY GLOVES ARE NOT', 'MEASURED IN NANOMETERS. AND PAIN', 'LOOK DOWN HERE', 'TINY BUT FULLY STACKED'],
    dance: 'THE LITTLE GUY'
  };

  /* Hims & Hers: a shiny bald head with one single heroic hair, a prescription-bottle body, capsules for fists */
  C.HIMS = {
    nick: 'The Prescription', c: '#c96a4a', d: '#4a2418', build: { body: 'box', arm: .9, leg: .9, foot: 'round' },
    torso(g, o) { const y = o.y0; box(g, -44, -194 + y, 88, 116, 8, '#e8862f'); g.save(); g.globalAlpha = .4; box(g, -36, -186 + y, 14, 100, 6, '#fff'); g.restore(); box(g, -50, -214 + y, 100, 22, 6, '#fff'); for (let i = 0; i < 9; i++) line(g, [[-46 + i * 11, -212 + y], [-46 + i * 11, -194 + y]], '#ddd', 2); box(g, -38, -128 + y, 76, 44, 3, '#fff'); txt(g, 'Rx', -24, -112 + y, 10, '#c96a4a'); txt(g, 'TAKE 1', 10, -112 + y, 6, '#333', '"Press Start 2P"'); txt(g, 'DAILY. OR 9', 0, -96 + y, 5, '#333', '"Press Start 2P"'); },
    plateY: -172,
    head(g, o) {
      const hy = o.hy, t = tsec(o); ell(g, 0, hy + 30, 34, 34, 0, '#f2c9a5'); g.save(); g.globalAlpha = .8; ell(g, -12, hy + 8, 10, 6, -.4, '#fff'); g.restore(); for (const s of [-1, 1]) ell(g, s * 34, hy + 34, 6, 10, 0, '#e8b48d');
      g.strokeStyle = '#3a2210'; g.lineWidth = 2.5; g.beginPath(); g.moveTo(2, hy - 3); g.bezierCurveTo(6, hy - 30, 20 + Math.sin(t * 3) * 10, hy - 34, 16 + Math.sin(t * 3 + 1) * 14, hy - 56); g.stroke();
      eyes(g, o, o.dir * 4, hy + 30, 7, 12, { iris: '#4a2418' }); mouth(g, o, o.dir * 4, hy + 48, 14, 'smile');
    },
    hand(g, o) { const s = (o.front ? 1.4 : 1.1) * o.s; g.save(); g.translate(o.x, o.y); g.scale(o.dir * s, s); PROPS.pill(g, 1); g.restore(); },
    moves: [['MIRACLE REGROWTH', 'lasso', 'hair'], ['TELEHEALTH VISIT', 'warp', 'phone'], ['PILL STORM', 'rain', 'pill']],
    quips: ['ASK YOUR DOCTOR ABOUT LOSING', 'SIDE EFFECTS INCLUDE YOU', 'ONE HAIR. ONE DREAM', 'VIDEO VISIT IN 5 MINUTES'],
    dance: 'THE HAIR FLIP'
  };

  /* Intel: a battered chip head with band-aids and +++ on its forehead, a leg in a cast, taped-up fists */
  C.INTC = {
    nick: 'Plus Plus Plus', c: '#0071c5', d: '#00285a', build: { body: 'box', arm: 1, leg: 1, foot: 'boot' },
    torso(g, o) { const y = o.y0; box(g, -46, -202 + y, 92, 124, 8, '#5b6b7d'); box(g, -40, -196 + y, 80, 112, 6, '#6c7d90'); g.save(); g.translate(14, -110 + y); g.rotate(.25); box(g, -24, -14, 48, 28, 3, '#0071c5'); poly(g, [[16, -14], [24, -14], [24, -4]], '#6c7d90'); txt(g, 'INSIDE?', 0, 4, 6, '#fff', '"Press Start 2P"'); g.restore(); txt(g, '14NM+++', -18, -90 + y, 6, '#ffd60a', '"Press Start 2P"'); },
    plateY: -172,
    head(g, o) {
      const hy = o.hy; box(g, -38, hy, 76, 64, 6, '#0b7fd6'); box(g, -30, hy + 8, 60, 48, 4, '#c9ced6'); eyes(g, o, o.dir * 4, hy + 30, 7, 12, { iris: '#00285a', down: 2 });
      for (const s of [-1, 1]) { g.save(); g.globalAlpha = .5; ell(g, o.dir * 4 + s * 12, hy + 40, 7, 3, 0, '#7b5ea7'); g.restore(); }
      mouth(g, o, o.dir * 4, hy + 50, 12, 'flat');
      g.save(); g.translate(-18, hy + 14); g.rotate(-.6); box(g, -14, -5, 28, 10, 3, '#f2c9a5'); for (let i = 0; i < 3; i++) dot(g, -4 + i * 4, 0, 1, '#c98d64'); g.restore();
      txt(g, '+++', 20, hy + 6, 12, '#ffd60a');
    },
    foot(g, o) { if (o.lead) { box(g, o.x - 16, o.y - 40, 32, 42, 6, '#f6f6f2'); for (let i = 0; i < 3; i++) line(g, [[o.x - 12, o.y - 34 + i * 10], [o.x + 8, o.y - 30 + i * 10]], '#ccc', 1.5); txt(g, 'ow', o.x, o.y - 8, 7, '#e0002a'); } else box(g, o.x - 16 + o.dir * 4, o.y - 13, 32, 14, 6, '#fff'); },
    hand(g, o) { const r = (o.front ? 20 : 16) * o.s; dot(g, o.x, o.y, r, '#f4f1e8'); for (let i = -2; i <= 2; i++) line(g, [[o.x - r * .9, o.y + i * r * .3], [o.x + r * .9, o.y + i * r * .3 - r * .2]], '#d7d2c4', 2); },
    moves: [['14NM+++', 'swarm', 'plus'], ['FAB DELAY', 'slowmo'], ['GOVERNMENT BAILOUT', 'drop', 'moneybag']],
    quips: ['NEXT NODE IS DEFINITELY ON TIME', 'I WAS INSIDE FIRST', 'TAPED UP AND READY', 'COMEBACK ARC LOADING...'],
    dance: 'THE COMEBACK'
  };

  /* Broadcom: a top-hatted tycoon with a monocle, a vacuum-cleaner belly full of companies it swallowed, nozzle hands */
  C.AVGO = {
    nick: 'The Acquirer', c: '#cc092f', d: '#45030f', build: { body: 'barrel', arm: 1.05, armS: 'bands', leg: 1, foot: 'boot' },
    torso(g, o) {
      const y = o.y0; box(g, -50, -202 + y, 100, 126, 40, '#cc092f'); box(g, -36, -170 + y, 72, 74, 20, '#ffffff30'); for (let i = 0; i < 8; i++) { const x = -26 + (i % 4) * 14 + Math.sin(o.t / 300 + i) * 2, yy = -150 + y + Math.floor(i / 4) * 22; box(g, x, yy, 12, 12, 2, ['#ffd60a', '#7fd3ff', '#00c27a', '#ff3b8a'][i % 4]); }
      line(g, [[-o.dir * 46, -110 + y], [-o.dir * 70, -80 + y], [-o.dir * 60, -40]], '#333', 8);
    },
    plateY: -112,
    head(g, o) {
      const hy = o.hy, D = o.dir; box(g, -34, hy + 6, 68, 56, 8, '#2a2a2a'); box(g, -28, hy + 12, 56, 44, 4, '#cc092f'); eyes(g, o, D * 4 - D * 6, hy + 30, 6, 10, { iris: '#111' }); ring(g, D * 14, hy + 30, 10, '#d4af37', 2.5); line(g, [[D * 24, hy + 32], [D * 30, hy + 60]], '#d4af37', 1.5);
      box(g, -28, hy - 30, 56, 38, 3, '#111'); box(g, -40, hy + 4, 80, 8, 3, '#111'); box(g, -28, hy - 2, 56, 6, 0, '#cc092f'); mouth(g, o, D * 4, hy + 48, 16, 'grin');
    },
    hand(g, o) { const r = (o.front ? 20 : 16) * o.s; g.save(); g.translate(o.x, o.y); g.scale(o.dir, 1); box(g, -r, -r * .5, r * 1.4, r, 3, '#333'); poly(g, [[r * .3, -r * .9], [r * 1.1, -r * 1.1], [r * 1.1, r * 1.1], [r * .3, r * .9]], '#555'); box(g, r * 1.05, -r * 1.1, 4, r * 2.2, 1, '#111'); g.restore(); },
    moves: [['HOSTILE TAKEOVER', 'vacuum', 'chip'], ['THE BUNDLE', 'trap', 'bundle'], ['PRICE HIKE', 'launch']],
    quips: ['I BOUGHT YOUR COMPANY. AND YOUR CORNER', 'YOUR LICENSE PRICE JUST WENT UP 10X', 'EVERYTHING IS A BUNDLE NOW', 'CONSIDER YOURSELF ACQUIRED'],
    dance: 'THE MERGER'
  };

  /* Marvell: spiky glowing fiber-optic hair, a network-switch body full of blinking ports, cable plugs for fists */
  C.MRVL = {
    nick: 'The Interconnect', c: '#9b1b30', d: '#3a0812', build: { body: 'box', arm: .95, leg: .95, foot: 'boot' },
    torso(g, o) { const y = o.y0; box(g, -50, -200 + y, 100, 122, 6, '#2a2d33'); for (let r = 0; r < 3; r++) for (let k = 0; k < 6; k++) { const x = -42 + k * 14, yy = -128 + y + r * 14; box(g, x, yy, 11, 10, 1, '#111'); dot(g, x + 9, yy + 2, 1.5, (Math.floor(o.t / 120) + k * 3 + r * 5) % 7 < 3 ? '#3cff6e' : '#ffb020'); } line(g, [[-30, -86 + y], [-40, -40], [-20, 0]], '#7fd3ff', 3); line(g, [[20, -86 + y], [36, -40], [18, 0]], '#ff3b8a', 3); },
    plateY: -172,
    head(g, o) {
      const hy = o.hy, t = tsec(o); for (let i = 0; i < 13; i++) { const a = -PI / 2 + (i - 6) * .2, L = 50 + (i % 3) * 14, x2 = Math.cos(a) * L, y2 = hy + 28 + Math.sin(a) * L; line(g, [[0, hy + 26], [x2 + Math.sin(t * 2 + i) * 3, y2]], '#ffffff50', 2); dot(g, x2 + Math.sin(t * 2 + i) * 3, y2, 3.5, `hsl(${(i * 40 + t * 120) % 360} 100% 65%)`); }
      dot(g, 0, hy + 34, 32, '#9b1b30'); box(g, -24, hy + 22, 48, 16, 6, '#111'); for (const s of [-1, 1]) box(g, o.dir * 3 + s * 10 - 5, hy + 26, 10, 8, 2, o.hurt ? '#ff3b5c' : '#7fd3ff'); mouth(g, o, o.dir * 3, hy + 50, 14, 'grin');
    },
    hand(g, o) { const s = (o.front ? 1.25 : 1) * o.s; g.save(); g.translate(o.x, o.y); g.scale(o.dir * s, s); box(g, -14, -12, 22, 24, 3, '#7fd3ff'); box(g, 6, -9, 12, 18, 2, '#eef'); for (let i = 0; i < 4; i++) g.fillStyle = '#d4af37', g.fillRect(8 + (i % 2) * 5, -6 + Math.floor(i / 2) * 7, 3, 4); line(g, [[-14, 0], [-30, 6]], '#333', 4); g.restore(); },
    moves: [['OPTICAL OVERDRIVE', 'beam'], ['CABLE MANAGEMENT', 'lasso', 'cable'], ['PACKET STORM', 'swarm', 'packet']],
    quips: ['YOU HAVE 100% PACKET LOSS', 'PLUGGED IN AND PUMPED UP', 'MY HAIR IS FASTER THAN YOUR NETWORK', 'LATENCY? NEVER HEARD OF HER'],
    dance: 'THE HANDSHAKE'
  };

  /* Take-Two: a tear-off calendar head whose year keeps flipping one later, a COMING SOON game box, gamepad fists */
  C.TTWO = {
    nick: 'Delayed Again', c: '#f2b705', d: '#3a2c00', build: { body: 'box', arm: .95, leg: .95, foot: 'boot' },
    torso(g, o) { const y = o.y0; box(g, -46, -204 + y, 92, 126, 4, '#1a1a1a'); box(g, -40, -198 + y, 80, 114, 3, '#2d2240'); for (let i = 0; i < 5; i++) dot(g, -30 + i * 15, -110 + y + Math.sin(i * 2) * 8, 6, ['#ff3b8a', '#ffd60a', '#7fd3ff', '#ff6a2b', '#00e58f'][i]); box(g, -40, -100 + y, 80, 16, 2, '#e0002a'); txt(g, 'COMING SOON', 0, -88 + y, 6, '#fff', '"Press Start 2P"'); },
    plateY: -172,
    head(g, o) {
      const hy = o.hy - 4, t = tsec(o), yr = 2025 + Math.floor(t / 3) % 4, tear = (t % 3) / 3; box(g, -40, hy, 80, 74, 6, '#fff'); box(g, -40, hy, 80, 18, 6, '#e0002a'); for (const s of [-1, 1]) dot(g, s * 22, hy + 2, 4, '#666');
      txt(g, String(yr), 0, hy + 64, 15, '#111'); eyes(g, o, o.dir * 4, hy + 34, 7, 13, { iris: '#111' });
      if (tear > .8) { g.save(); g.globalAlpha = 1 - (tear - .8) * 5; g.translate(30 * (tear - .8) * 5, -40 * (tear - .8) * 5); g.rotate((tear - .8) * 4); box(g, -40, hy + 18, 80, 56, 2, '#fafafa'); txt(g, String(yr), 0, hy + 64, 15, '#888'); g.restore(); }
    },
    hand(g, o) { const s = (o.front ? 1.15 : .9) * o.s; g.save(); g.translate(o.x, o.y); g.scale(s, s); g.fillStyle = '#222'; g.beginPath(); g.ellipse(-10, 4, 11, 13, 0, 0, TAU); g.ellipse(10, 4, 11, 13, 0, 0, TAU); g.fill(); box(g, -14, -10, 28, 16, 6, '#222'); box(g, -14, -2, 8, 3, 1, '#aaa'); box(g, -11.5, -4.5, 3, 8, 1, '#aaa'); for (const [x, y, c] of [[10, -5, '#e0002a'], [14, -1, '#00c27a'], [6, -1, '#7fd3ff']]) dot(g, x, y, 2, c); g.restore(); },
    moves: [['DELAYED AGAIN', 'drop', 'calendar'], ['FIVE-STAR WANTED LEVEL', 'swarm', 'star'], ['CHEAT CODE: BIG MODE', 'giant']],
    quips: ['MY NEXT PUNCH LANDS FALL 2027', 'WORTH THE WAIT, PROBABLY', 'PREORDER YOUR LOSS', 'TRAILER 3 COMING SOON'],
    dance: 'THE LAUNCH DAY'
  };

  /* ---------- fallback: any stock without a character gets an absurd household-object head picked from its ticker ---------- */
  const OBJ = ['toaster', 'fishbowl', 'cone', 'lamp', 'bucket', 'cactus'];
  function hash(t) { return [...String(t)].reduce((h, c) => (h * 131 + c.charCodeAt(0)) >>> 0, 17); }
  const KINDS_ALL = ['drop', 'throw', 'trap', 'eyes', 'swarm', 'hypno', 'topple', 'flurry', 'flip', 'inflate', 'clone', 'launch', 'vacuum', 'sleep', 'roll', 'giant', 'shrink', 'confetti', 'smite', 'burrow'];
  const FB_PROPS = ['star', 'coin', 'dice', 'cash', 'invoice', 'peanut', 'diamond', 'packet'];
  function fallback(T, c, d) {
    const k = hash(T), obj = OBJ[k % OBJ.length];
    const ks = [KINDS_ALL[k % KINDS_ALL.length], KINDS_ALL[(k >>> 5) % KINDS_ALL.length], KINDS_ALL[(k >>> 10) % KINDS_ALL.length]];
    if (ks[1] === ks[0]) ks[1] = KINDS_ALL[(KINDS_ALL.indexOf(ks[0]) + 7) % KINDS_ALL.length]; if (ks[2] === ks[0] || ks[2] === ks[1]) ks[2] = KINDS_ALL[(KINDS_ALL.indexOf(ks[1]) + 5) % KINDS_ALL.length];
    const pr = FB_PROPS[(k >>> 3) % FB_PROPS.length];
    return {
      generic: true, obj, build: null,
      head(g, o) {
        const hy = o.hy, cy = hy + 30, t = tsec(o);
        if (obj === 'toaster') { box(g, -42, hy + 10, 84, 54, 14, '#c9ced6'); box(g, -26, hy + 4, 18, 10, 2, '#222'); box(g, 8, hy + 4, 18, 10, 2, '#222'); const up = (Math.sin(t * 1.5) + 1) * 8; box(g, -24, hy - 6 - up, 14, 18, 4, '#d9a15b'); box(g, 10, hy - 2 - up * .6, 14, 14, 4, '#d9a15b'); box(g, o.dir * 40, hy + 30, 8, 14, 2, '#111'); }
        else if (obj === 'fishbowl') { g.save(); g.globalAlpha = .6; dot(g, 0, cy, 38, '#bfe8ff'); g.restore(); ring(g, 0, cy, 38, '#ffffffaa', 3); box(g, -40, cy + 14, 80, 6, 0, '#7fd3ff55'); const fx = Math.sin(t * 1.4) * 16; ell(g, fx, cy + 4, 10, 6, 0, '#ff8a00'); poly(g, [[fx - Math.sign(Math.cos(t * 1.4)) * 10, cy + 4], [fx - Math.sign(Math.cos(t * 1.4)) * 18, cy - 2], [fx - Math.sign(Math.cos(t * 1.4)) * 18, cy + 10]], '#ff8a00'); }
        else if (obj === 'cone') { poly(g, [[-40, hy + 64], [40, hy + 64], [8, hy - 30], [-8, hy - 30]], '#ff6a00'); box(g, -26, hy + 12, 52, 10, 1, '#fff'); box(g, -18, hy - 10, 36, 8, 1, '#fff'); box(g, -46, hy + 58, 92, 8, 2, '#e05a00'); }
        else if (obj === 'lamp') { poly(g, [[-44, hy + 40], [44, hy + 40], [26, hy - 8], [-26, hy - 8]], c); box(g, -4, hy + 40, 8, 26, 2, '#555'); g.save(); g.globalAlpha = .25 + .15 * Math.sin(t * 3); poly(g, [[-44, hy + 40], [44, hy + 40], [70, hy + 120], [-70, hy + 120]], '#fff6b0'); g.restore(); }
        else if (obj === 'bucket') { poly(g, [[-40, hy + 2], [40, hy + 2], [32, hy + 64], [-32, hy + 64]], '#9aa3ad'); g.strokeStyle = '#666'; g.lineWidth = 3; g.beginPath(); g.arc(0, hy + 6, 40, PI, 0); g.stroke(); ell(g, 0, hy + 2, 40, 8, 0, '#6b7380'); }
        else { box(g, -22, hy - 10, 44, 76, 20, '#3caa5a'); for (const s of [-1, 1]) box(g, s * 22 + (s > 0 ? 0 : -16), hy + 10, 16, 30, 8, '#3caa5a'); for (let i = 0; i < 10; i++) line(g, [[-16 + (i % 5) * 8, hy + (i < 5 ? 6 : 46)], [-20 + (i % 5) * 8, hy + (i < 5 ? 0 : 40)]], '#fff', 1.5); dot(g, 0, hy - 12, 7, '#ff3b8a'); }
        if (obj === 'fishbowl') return; eyes(g, o, o.dir * 4, obj === 'cone' ? hy + 36 : cy + (obj === 'lamp' ? -4 : 0), 8, 13, { brow: .8 }); mouth(g, o, o.dir * 4, obj === 'cone' ? hy + 52 : cy + 18, 16, 'grin');
      },
      hand(g, o) { glove(g, o, c, '#fff'); },
      moves: [[T + ' BREAKOUT', ks[0], pr], [T + ' SQUEEZE', ks[1], pr], [T + ' RALLY', ks[2], pr]],
      quips: null, dance: null
    };
  }

  window.TKF = {
    char(t) { return C[t] || null; },
    list() { return Object.keys(C); },
    fallback, prop, PROPS, rr
  };
})();
