// Prints the volatility number a Marathon track needs (SIGMAS in .env), from the live site's
// 1-minute Base pool candles. Usage: node script/sigma.js NVDA TSLA [META GOOGL ...]
// sigma = standard deviation of (1-min return A - 1-min return B), in units of 1e-12.
const SITE = process.env.SITE || 'https://ticker-kombat.onrender.com';

async function hist(t) {
  const r = await fetch(`${SITE}/api/history?sym=${t}`);
  if (!r.ok) throw new Error(`${t}: HTTP ${r.status}`);
  const j = await r.json();
  return new Map(j.t.map((x, i) => [x, j.c[i]]));
}

(async () => {
  const ticks = process.argv.slice(2);
  if (!ticks.length || ticks.length % 2) throw new Error('pass tickers in pairs, e.g. NVDA TSLA');
  const out = [];
  for (let i = 0; i < ticks.length; i += 2) {
    const [a, b] = await Promise.all([hist(ticks[i]), hist(ticks[i + 1])]);
    const ts = [...a.keys()].filter((t) => b.has(t)).sort((x, y) => x - y);
    const d = [];
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] !== 60) continue;
      d.push(a.get(ts[k]) / a.get(ts[k - 1]) - (b.get(ts[k]) / b.get(ts[k - 1])));
    }
    const mu = d.reduce((x, y) => x + y, 0) / d.length;
    let sd = Math.sqrt(d.reduce((x, y) => x + (y - mu) ** 2, 0) / (d.length - 1));
    // floor at 0.03%/min so a quiet weekend tape can't make leads look decisive
    sd = Math.max(sd, 0.0003);
    const s = Math.round(sd * 1e12);
    console.log(`${ticks[i]} vs ${ticks[i + 1]}: ${d.length} minutes, sigma ${(sd * 100).toFixed(4)}%/min -> ${s}`);
    out.push(s);
  }
  console.log(`SIGMAS=${out.join(',')}`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
