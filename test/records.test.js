// The fight recorder: rounds come from block time, moves are measured from the price at the bell, and every trade
// carries each side's integer dollar tick (what the contract's knockdown scan reads) so replays can rebuild it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ethers } = require('ethers');

test('recorder saves per-trade dollar ticks, the ticks at the bell, and assigns rounds by block time', async () => {
  process.env.DATA_DIR = path.join(os.tmpdir(), 'tk-records-test-' + process.pid);
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  const { startRecords } = require('../keeper/records');
  const pA = '0x2836e062a3fe75943a7f4a552e2365b98e414e75', pB = '0x880db7dda4407d99508574e680d067d1164b3cfe';
  const bell = 1796832660, id = (15n << 64n) | 0n;
  const b8 = (s) => ethers.hexlify(ethers.toUtf8Bytes(s.padEnd(8, '\0')));
  let result = 0n;
  const contract = {
    status: async () => ({ id }),
    getCard: async () => [pA, pB, b8('SNDK'), b8('SPCX'), true, 3n, 2000000000n],
    getFight: async () => ({ amtA: 100000n, amtB: 100000n, round: 0n, stage: 0n, winsA: 0n, winsB: 0n, result, ko: false, bell: BigInt(bell), lastA: 0n, lastB: 0n }),
    interface: { parseLog: () => null },
  };
  const book = { live: async () => [{ i: 15 }], bridges: async () => [null, null] };
  const provider = { getBlockNumber: async () => 1, getLogs: async () => [], call: async () => '0x' };
  const ev = (pool, ts, p, tk, n) => ({ pool, k: `${n}:0`, ts, tx: '0x' + String(n).padStart(64, '0'), p, tk, buy: false, usd: 100, usdq: true });
  const script = [
    { cursor: 'c1', pools: { [pA]: { p: 7.4455, tk: -256246, usdq: true }, [pB]: { p: 1.386, tk: 5000, usdq: true } }, events: [] },
    // a trade one second before the bell (seen late by the recorder): it sets the bell price, it is not in round 1
    { cursor: 'c2', pools: {}, events: [ev(pA, bell - 1, 7.4455, -256247, 1)] },
    { cursor: 'c3', pools: {}, events: [ev(pA, bell, 7.4426, -256250, 2), ev(pA, bell + 3, 7.4378, -256257, 3), ev(pB, bell + 4, 1.3862, 5003, 4)] },
  ];
  let k = 0;
  const swapsFn = () => script[k++] || { cursor: 'c9', pools: {}, events: [] };
  const realNow = Date.now;
  Date.now = () => bell * 1000 + 30000; // the recorder's own clock is irrelevant: block time decides the round
  const t = startRecords({ rounds: '0xBafdcA1211f86F955b56CeAa56093136C82e9D3f', provider, contract, book, swapsFn, roster: async () => [], everyMs: 5, findEveryMs: 0, log: () => {} });
  try {
    for (let i = 0; i < 100 && k < script.length + 1; i++) await new Promise((r) => setTimeout(r, 5));
  } finally { clearInterval(t); Date.now = realNow; }
  const rec = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'fights', 'bafdca-15-0.json'), 'utf8'));
  assert.deepStrictEqual(rec.trades.map((x) => x.ts), [bell, bell + 3, bell + 4]);
  assert.deepStrictEqual(rec.tk0['1'], [-256247, 5000]);
  assert.deepStrictEqual(rec.trades.map((x) => [x.tkA, x.tkB]), [[-256250, 5000], [-256257, 5000], [-256257, 5003]]);
  // measured from the bell price (the pre-bell trade), so the first in-round trade's own move counts
  assert.ok(rec.trades[0].retA < 0);
  assert.strictEqual(rec.trades[0].retA, +(7.4426 / 7.4455 - 1).toFixed(8));
});
