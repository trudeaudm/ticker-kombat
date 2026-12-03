// node --test test/knockdowns-counter.test.js — the knockdown dry-run counter (keeper/knockdowns.js), mocked chain.
const test = require('node:test');
const assert = require('node:assert');
const { ethers } = require('ethers');
process.env.DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'kd-'));
const { startKnockdowns, report, _store } = require('../keeper/knockdowns');

const IF = new ethers.Interface(['function observe(uint32[]) view returns (int56[], uint160[])', 'function token0() view returns (address)', 'function token1() view returns (address)']);
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', STOCK = '0x' + '11'.repeat(20);
const PA = '0x' + 'aa'.repeat(20), PB = '0x' + 'bb'.repeat(20);
const TS = 1_000_000_020; // latest block time; last whole minute = [999_999_900, +60)

// pool A: stock is token0, tick 100 then 96 from 999_999_930 (A drops 4 ticks and stays down -> TKO at 10 KO = 10 ticks)
// pool B: stock is token1 (inverted), tick constant
const tickAt = { [PA]: (t) => (t >= 999_999_930 ? 96 : 100), [PB]: () => -50 };
const cum = (p, t) => { let s = 0n; for (let x = 999_999_000; x < t; x++) s += BigInt(tickAt[p](x)); return s; };

class Mock extends ethers.AbstractProvider {
  constructor() { super(8453); }
  async _detectNetwork() { return ethers.Network.from(8453); }
  async _perform(req) {
    if (req.method === 'getBlockNumber') return 123;
    if (req.method === 'getBlock') return { number: 123, timestamp: TS, hash: '0x' + '00'.repeat(32), parentHash: '0x' + '00'.repeat(32), nonce: '0x0000000000000000', difficulty: 0n, gasLimit: 0n, gasUsed: 0n, miner: ethers.ZeroAddress, extraData: '0x', transactions: [] };
    if (req.method === 'call') {
      const to = req.transaction.to.toLowerCase(), d = IF.parseTransaction({ data: req.transaction.data });
      if (d.name === 'token0') return IF.encodeFunctionResult('token0', [to === PA ? STOCK : USDC]);
      if (d.name === 'token1') return IF.encodeFunctionResult('token1', [to === PA ? USDC : STOCK]);
      return IF.encodeFunctionResult('observe', [d.args[0].map((a) => cum(to, TS - Number(a))), d.args[0].map(() => 0n)]);
    }
    throw new Error('unexpected ' + req.method);
  }
}

test('reads a minute second by second and replays it under any thresholds', async () => {
  const book = { live: async () => [{ i: 0, A: 'AAA', B: 'BBB', bo: 3, ko: 10n ** 9n, poolA: PA, poolB: PB }], bridges: async () => [null, null] };
  const t = startKnockdowns({ rounds: '0x' + 'cc'.repeat(20), provider: new Mock(), book, log: () => {} });
  for (let i = 0; i < 50 && !_store.cards[Object.keys(_store.cards)[0]]; i++) await new Promise((r) => setTimeout(r, 20));
  clearInterval(t);
  const C = Object.values(_store.cards)[0];
  assert.equal(C.minutes.length, 1);
  assert.equal(C.minutes[0].t, 999_999_900);
  assert.equal(C.minutes[0].lead[0], 100 - 50); // A's tick minus B's turned tick (-(-50) = 50)
  assert.equal(C.minutes[0].lead[30], 96 - 50);
  C.minutes[0].t = Date.now() / 1000; // inside the report window
  const r = report({});
  assert.equal(r.cards[0].knockdowns, 1);
  assert.equal(r.cards[0].tko, 1);
  assert.equal(r.cards[0].examples[0].by, 'BBB');
  assert.equal(report({ kd: 50 }).cards[0].knockdowns, 0); // a 4-tick drop is under 50% of a 10-tick KO
  assert.equal(r.cards[0].biggestOneSecondSwingPctOfKo.max, 40);
});
