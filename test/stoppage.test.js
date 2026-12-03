// node --test test/stoppage.test.js — the keeper's early-stoppage pass (keeper/stoppage.js), mocked contract.
const test = require('node:test');
const assert = require('node:assert');
const { checkStoppages, latestSecond } = require('../keeper/stoppage');

test('latestSecond: only inside a scoring minute, the last finished second', () => {
  const bell = 1000;
  assert.equal(latestSecond(1000, bell, 0), -1); // the bell itself
  assert.equal(latestSecond(1002, bell, 0), 1);
  assert.equal(latestSecond(1060, bell, 0), 59);
  assert.equal(latestSecond(1061, bell, 0), -1); // the break: checkpoint's job
  assert.equal(latestSecond(1125, bell, 1), 4); // round 2 starts at bell + 120
});

function mock({ stopAt = null, fight = {} } = {}) {
  const sent = [], asked = [];
  const f = { result: 0n, amtA: 1n, amtB: 1n, bell: 1000n, round: 0n, ...fight };
  const stoppage = async (id, sec) => { sent.push([id, sec]); return { hash: '0xabc', wait: async () => {} }; };
  stoppage.staticCall = async (id, sec) => { asked.push(Number(sec)); if (stopAt == null || Number(sec) < stopAt) throw Object.assign(new Error('NoStoppage'), { code: 'CALL_EXCEPTION' }); };
  stoppage.estimateGas = async () => 100000n;
  return {
    sent, asked,
    contract: { status: async () => ({ id: 7n }), getFight: async () => f, stoppage },
    book: { live: async () => [{ i: 0, bo: 3, ko: 10n ** 9n }, { i: 1, bo: 1, ko: 0n }] },
  };
}
const prov = (ts) => ({ getBlock: async () => ({ timestamp: ts }) });

test('asks each second once and sends only when the contract agrees', async () => {
  const m = mock({ stopAt: 21 }), state = new Map();
  assert.equal(await checkStoppages({ contract: m.contract, provider: prov(1021), book: m.book, state, log: () => {} }), 0);
  assert.equal(await checkStoppages({ contract: m.contract, provider: prov(1021), book: m.book, state, log: () => {} }), 0); // same second: not asked again
  assert.deepEqual(m.asked, [20]);
  assert.equal(await checkStoppages({ contract: m.contract, provider: prov(1022), book: m.book, state, log: () => {} }), 1);
  assert.deepEqual(m.sent, [[7n, 21]]);
});

test('skips settled, one-sided and between-round fights', async () => {
  for (const fight of [{ result: 1n }, { amtB: 0n }]) {
    const m = mock({ stopAt: 0, fight });
    await checkStoppages({ contract: m.contract, provider: prov(1030), book: m.book, state: new Map(), log: () => {} });
    assert.deepEqual(m.asked, []);
  }
  const m = mock({ stopAt: 0 });
  await checkStoppages({ contract: m.contract, provider: prov(1090), book: m.book, state: new Map(), log: () => {} }); // in the break
  assert.deepEqual(m.asked, []);
});

test('wildcards with a KO are checked only on contracts that score them', async () => {
  for (const [wild, n] of [[true, 2], [false, 1], [undefined, 1]]) {
    const m = mock({ stopAt: 99 });
    m.book.live = async () => [{ i: 0, bo: 3, ko: 10n ** 9n }, { i: 1, bo: 1, ko: 3n * 10n ** 9n }, { i: 2, bo: 1, ko: 0n }];
    const ids = [];
    m.contract.status = async (i) => { ids.push(i); return { id: 7n }; };
    if (wild !== undefined) m.contract.wildcardKnockdowns = async () => wild;
    await checkStoppages({ contract: m.contract, provider: prov(1021), book: m.book, state: new Map(), log: () => {} });
    assert.equal(ids.length, n);
  }
});
