// node --test test/  — roster discovery: follows Coinbase's next page, adds KNOWN_STOCKS, and picks each stock's
// Slipstream pool from its full pool list (not the one pair the old batch call returned). No network: this file, preloaded with ROSTER_MOCK=1, stands in for Coinbase and DexScreener.
if (process.env.ROSTER_MOCK) { // preloaded into the server: answer its upstream calls with fixtures
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const A = { AMD: '0xb2000000000000000000000d8ce462e99ee7a47b', ANT: '0xb20000000000000000000016e38fd364d271ba28', AMZN: '0xb200000000000000000000d9192b6b456483c2e8' };
  const pair = (addr, tok, sym, dex, labels, h1, tx) => ({
    chainId: 'base', dexId: dex, labels, pairAddress: addr, priceUsd: '100', priceNative: '100',
    baseToken: { address: tok, symbol: sym + 'c' }, quoteToken: { address: USDC, symbol: 'USDC' },
    txns: { m5: { buys: 10, sells: 10 }, h1: { buys: tx / 2, sells: tx / 2 } }, volume: { m5: h1 / 12, h1 }, liquidity: { usd: 300000 },
  });
  const V4 = (n) => '0x' + String(n).repeat(64);
  const SLIP = { AMD: '0x138cb591c4a7d854d796e1906af8228d84cb7642', ANT: '0x599c4225fe90214795a0be228d20d7680f8ced15', AMZN: '0x532e0f46d1e528507fc9454d5847c231f23bddf6' };
  const pools = {
    [A.AMD]: [pair(V4(1), A.AMD, 'AMD', 'uniswap', ['v4'], 50, 6), pair(SLIP.AMD, A.AMD, 'AMD', 'aero', undefined, 1000, 30)],
    [A.ANT]: [pair(V4(2), A.ANT, 'ANT', 'uniswap', ['v4'], 80, 14), pair(SLIP.ANT, A.ANT, 'ANT', 'aero', undefined, 1000, 30)],
    [A.AMZN]: [pair(SLIP.AMZN, A.AMZN, 'AMZN', 'aero', undefined, 1000, 30)],
  };
  globalThis.__calls = [];
  let asked = 0;
  globalThis.fetch = async (url) => {
    url = String(url); globalThis.__calls.push(url);
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (process.env.ROSTER_MOCK === 'crowd') { // 400 stocks nobody trades listed ahead of AMZN; DexScreener refuses past 100 lists
      if (url.startsWith('https://api.coinbase.com')) return ok({ tokens: [...Array(400)].map((_, i) => ({ symbol: 'Z' + i + 'c', contract_address: '0xa1' + String(i).padStart(38, '0') })) });
      if (url.includes('/token-pairs/v1/') && url.includes('/0x') && !url.endsWith('0006') && !url.endsWith('33bf') && ++asked > 100) { console.log('MOCK429'); return { ok: false, status: 429, body: null }; }
    }
    if (url === 'https://api.coinbase.com/v1/tokenized-stocks') return ok({ tokens: [{ symbol: 'AMDc', contract_address: A.AMD }], next_page_token: 'p2' });
    if (url === 'https://api.coinbase.com/v1/tokenized-stocks?page_token=p2') return ok({ tokens: [{ symbol: 'ANTc', contract_address: A.ANT }] });
    if (url.startsWith('https://api.dexscreener.com/tokens/v1/')) throw new Error('batch tokens/v1 should not be used');
    let m = url.match(/token-pairs\/v1\/base\/(0x[0-9a-f]{40})$/);
    if (m) return ok(pools[m[1]] || []);
    m = url.match(/latest\/dex\/pairs\/base\/(.+)$/);
    if (m) { // fresh numbers: 12x the hourly volume of the pool list
      const want = new Set(m[1].split(','));
      const all = Object.values(pools).flat().filter((p) => want.has(p.pairAddress));
      return ok({ pairs: all.map((p) => ({ ...p, labels: undefined, volume: { m5: 1000, h1: 12000 }, txns: { m5: { buys: 5, sells: 5 }, h1: { buys: 100, sells: 100 } } })) });
    }
    return ok([]); // bridge lookups etc.
  };
} else {
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const path = require('path');

test('roster finds every stock and its scoreable pool', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), ROUNDS: '', FIGHTERS: '', PAIRS: '', MIN_TX1H: '120', MIN_VOL5M_USD: '1000', ROSTER_MOCK: '1' };
  const srv = spawn(process.execPath, ['-r', __filename, path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
  try {
    let j;
    for (let i = 0; i < 50 && !j; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try { const r = await fetch(`http://127.0.0.1:${port}/api/roster`); if (r.ok) j = await r.json(); } catch (e) { /* not up yet */ }
    }
    assert.ok(j, 'roster answered\n' + log);
    const by = Object.fromEntries(j.stocks.map((s) => [s.t, s]));
    assert.equal(by.AMD.pair, '0x138cb591c4a7d854d796e1906af8228d84cb7642'); // from page 1, Slipstream over v4
    assert.equal(by.ANT.pair, '0x599c4225fe90214795a0be228d20d7680f8ced15'); // from page 2
    assert.equal(by.AMZN.pair, '0x532e0f46d1e528507fc9454d5847c231f23bddf6'); // from KNOWN_STOCKS
    assert.equal(by.AMD.tx1h, 200); // fresh numbers from latest/dex/pairs
    assert.equal(by.AMD.vol1h, 12000);
    assert.ok(by.MSFT && by.MU, 'known stocks listed');
    assert.match(log, /2 stocks from Coinbase in 2 page\(s\)/);
  } finally { srv.kill(); }
});

test('a long stock list never floods DexScreener: known stocks first, and a refusal stops the rest', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), ROUNDS: '', FIGHTERS: '', PAIRS: '', MIN_TX1H: '120', MIN_VOL5M_USD: '1000', ROSTER_MOCK: 'crowd' };
  const srv = spawn(process.execPath, ['-r', __filename, path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
  try {
    let j;
    for (let i = 0; i < 50 && !j; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try { const r = await fetch(`http://127.0.0.1:${port}/api/roster`); if (r.ok) j = await r.json(); } catch (e) { /* not up yet */ }
    }
    assert.ok(j, 'roster answered\n' + log);
    assert.equal(j.stocks.find((s) => s.t === 'AMZN').pair, '0x532e0f46d1e528507fc9454d5847c231f23bddf6'); // listed last, read first
    assert.equal(j.stocks[0].t, 'Z0'); // still in Coinbase's order
    assert.ok(log.split('MOCK429').length - 1 <= 6, 'only the requests already under way are refused');
    assert.equal(log.split('\n').filter((l) => /no pool list yet/.test(l)).length, 1, 'one log line, not hundreds');
  } finally { srv.kill(); }
});
}
