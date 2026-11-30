/* "Collect winnings" celebration, shared by the fights page and the Marathon.
   celebrateWin({ usd: 12.34, title: 'WINNINGS COLLECTED', lines: ['NVDA beat TSLA', '…'], quiet: false })
   A full-screen moment: gold coins rain, the amount counts up, a fanfare plays. Tap or Esc to close. */
(function () {
  const css = `
.tkcw{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;
 background:radial-gradient(ellipse at center,rgba(40,30,0,.92),rgba(0,0,0,.94));cursor:pointer;overflow:hidden;animation:tkcwIn .25s ease-out}
.tkcw .card{position:relative;z-index:2;text-align:center;max-width:520px;width:100%;padding:22px 16px;border-radius:18px;box-sizing:border-box;
 background:rgba(8,6,0,.72);box-shadow:0 0 0 2px rgba(255,214,10,.35),0 0 60px rgba(255,214,10,.25);animation:tkcwPop .55s cubic-bezier(.2,1.6,.4,1)}
.tkcw .t{font-family:Bungee,Impact,sans-serif;font-size:clamp(26px,7vw,46px);color:#ffd60a;letter-spacing:1px;
 text-shadow:0 0 18px rgba(255,214,10,.65),0 4px 0 #a36b00;line-height:1.05}
.tkcw .amt{font-family:Bungee,Impact,sans-serif;font-size:clamp(54px,17vw,112px);color:#00e58f;margin:10px 0 6px;
 text-shadow:0 0 28px rgba(0,229,143,.7),0 6px 0 #00663f;font-variant-numeric:tabular-nums}
.tkcw .l{font:600 15px/1.5 Inter,system-ui,sans-serif;color:#f4ecd0;margin:2px 0}
.tkcw .hint{font:400 12px Inter,system-ui,sans-serif;color:#b9ad86;margin-top:18px}
.tkcw .coin{position:absolute;top:-40px;z-index:1;width:26px;height:26px;border-radius:50%;
 background:radial-gradient(circle at 35% 30%,#fff6b0,#ffd60a 45%,#c98a00 100%);box-shadow:inset 0 -3px 0 rgba(0,0,0,.25),0 0 10px rgba(255,214,10,.5);
 animation:tkcwFall linear forwards}
.tkcw .coin::after{content:'$';position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font:800 14px Inter,sans-serif;color:#8a5a00}
.tkcw .ray{position:absolute;left:50%;top:50%;width:160vmax;height:160vmax;margin:-80vmax 0 0 -80vmax;z-index:0;opacity:.18;
 background:repeating-conic-gradient(#ffd60a 0 8deg,transparent 8deg 24deg);animation:tkcwSpin 14s linear infinite}
@keyframes tkcwIn{from{opacity:0}to{opacity:1}}
@keyframes tkcwPop{from{transform:scale(.4);opacity:0}to{transform:scale(1);opacity:1}}
@keyframes tkcwFall{to{transform:translateY(115vh) rotate(720deg)}}
@keyframes tkcwSpin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.tkcw .coin,.tkcw .ray{display:none}.tkcw .card{animation:none}}`;
  let styled = false;

  function fanfare() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ac = new AC(), out = ac.createGain();
      out.gain.value = 0.12;
      out.connect(ac.destination);
      const note = (f, at, dur, type = 'square') => {
        const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime + at;
        o.type = type;
        o.frequency.setValueAtTime(f, t);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(1, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(g).connect(out);
        o.start(t);
        o.stop(t + dur + 0.02);
      };
      [523, 659, 784, 1047].forEach((f, i) => note(f, i * 0.11, 0.2));
      note(1319, 0.48, 0.6);
      note(1047, 0.48, 0.6, 'triangle');
      for (let i = 0; i < 10; i++) { note(988, 0.75 + i * 0.09, 0.07); note(1319, 0.79 + i * 0.09, 0.12); }
      setTimeout(() => ac.close(), 2500);
    } catch (e) { /* no audio */ }
  }

  window.celebrateWin = function ({ usd = 0, title = 'WINNINGS COLLECTED', lines = [], quiet = false } = {}) {
    if (!styled) { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); styled = true; }
    const old = document.querySelector('.tkcw');
    if (old) old.remove();
    const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const el = document.createElement('div');
    el.className = 'tkcw';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', title);
    el.innerHTML = `<div class="ray"></div><div class="card"><div class="t">${esc(title)}</div><div class="amt">+$0.00</div>${lines.map((l) => `<div class="l">${esc(l)}</div>`).join('')}<div class="hint">Sent to your wallet · tap to close</div></div>`;
    for (let i = 0; i < 46; i++) {
      const c = document.createElement('i');
      c.className = 'coin';
      c.style.left = Math.random() * 100 + 'vw';
      c.style.animationDuration = 1.6 + Math.random() * 2.2 + 's';
      c.style.animationDelay = Math.random() * 1.4 + 's';
      const s = 16 + Math.random() * 18;
      c.style.width = c.style.height = s + 'px';
      el.appendChild(c);
    }
    document.body.appendChild(el);
    const amt = el.querySelector('.amt'), t0 = performance.now(), dur = 1200;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      amt.textContent = '+$' + (usd * e).toFixed(2);
      if (k < 1 && el.isConnected) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    if (!quiet) fanfare();
    const close = () => { el.remove(); document.removeEventListener('keydown', key); clearTimeout(timer); };
    const key = (e) => { if (e.key === 'Escape') close(); };
    el.onclick = close;
    document.addEventListener('keydown', key);
    const timer = setTimeout(close, 9000);
  };
})();
