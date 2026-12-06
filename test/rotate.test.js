// node --test test/*.test.js  — card rotation end to end against a fake contract: an idle card retires and a new
// card is added (or a retired one brought back) with the KO for its fight type. No network.
const test = require('node:test');
const assert = require('node:assert');
const { startRotation, koConfig } = require('../keeper/rotate');

const KEY = '0x' + '11'.repeat(32);
const addr = (n) => '0x' + String(n).repeat(40);
const stock = (t, n, tier = 'main') => ({ t, addr: addr(n), pair: addr(n + 1), tier, tx1h: 500, liq: 1e6 });

function fake(cards) {
  const sent = [];
  const fn = (name, ret) => Object.assign(async (...args) => { sent.push([name, args.slice(0, -1)]); if (ret) ret(args); return { hash: '0x' + name, wait: async () => ({}) }; },
    { estimateGas: async () => 100000n });
  const contract = {
    curator: async () => '0x0000000000000000000000000000000000000001',
    owner: async () => require('ethers').computeAddress(KEY),
    maxLive: async () => 2n,
    current: async () => [1n, 1000n],
    getFight: async () => ({ amtA: 0n, amtB: 0n }),
    setCardLive: fn('setCardLive', ([i, on]) => { cards[Number(i)].live = on; }),
    addCard: fn('addCard'),
    addCardVia: fn('addCardVia'),
  };
  const book = { all: async () => cards.map((x) => ({ ...x })), live: async () => cards.filter((x) => x.live), bridges: async () => [null, null], invalidate() {} };
  return { contract, book, sent };
}

async function run(cards, roster, ko) {
  const f = fake(cards);
  const logs = [];
  const t = startRotation({ rounds: addr(9), key: KEY, roster: async () => roster, ko, contract: f.contract, book: f.book, prep: async () => {},
    idleWindows: 0, firstMs: 0, everyMs: 3600000, log: (...a) => logs.push(a.join(' ')) });
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(t);
  assert.ok(!logs.some((l) => /error/.test(l)), logs.join('\n'));
  return f.sent;
}

test('an idle card retires and a new main card is added with KO_BPS_MAIN', async () => {
  const roster = [stock('META', 1), stock('GOOGL', 3), stock('NVDA', 5), stock('SNDK', 7)];
  const cards = [{ i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko: 10n ** 9n, live: true }];
  const sent = await run(cards, roster, koConfig({ KO_BPS_MAIN: '20' }));
  const add = sent.find((x) => x[0] === 'addCard');
  assert.ok(add, JSON.stringify(sent, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  assert.strictEqual(add[1][6], 3);
  assert.strictEqual(add[1][7], 20n * 10n ** 8n);
});

test('a retired card comes back only when its KO matches the one wanted now', async () => {
  const roster = [stock('META', 1), stock('GOOGL', 3)];
  const mk = (ko) => [{ i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko, live: false }];
  const same = await run(mk(10n ** 9n), roster, koConfig({}));
  assert.deepStrictEqual(same.map((x) => x[0]), ['setCardLive']);
  const diff = await run(mk(10n ** 9n), roster, koConfig({ KO_BPS_PAIRS: 'META/GOOGL:15' }));
  assert.deepStrictEqual(diff.map((x) => x[0]), ['addCard']);
  assert.strictEqual(diff[0][1][7], 15n * 10n ** 8n);
});

test('a stock under the $ volume floor never rotates in', async () => {
  const roster = [stock('META', 1), stock('GOOGL', 3), { ...stock('NVDA', 5), volOk: false }, stock('SNDK', 7), stock('AAPL', 8)];
  const cards = [{ i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko: 10n ** 9n, live: true }];
  const sent = await run(cards, roster, koConfig({}));
  const add = sent.find((x) => x[0] === 'addCard');
  assert.ok(add);
  assert.ok(![add[1][0], add[1][2]].includes(addr(5)), 'NVDA is under the floor');
});

test('an unstaked card with a thin stock retires even with nothing to replace it', async () => {
  const roster = [stock('META', 1), { ...stock('GOOGL', 3), volOk: false }];
  const cards = [{ i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko: 10n ** 9n, live: true }];
  const f = fake(cards);
  const t = startRotation({ rounds: addr(9), key: KEY, roster: async () => roster, ko: koConfig({}), contract: f.contract, book: f.book, prep: async () => {},
    idleWindows: 99, afterFights: 0, firstMs: 0, everyMs: 3600000, log: () => {} });
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(t);
  assert.deepStrictEqual(f.sent.map((x) => [x[0], x[1][1]]), [['setCardLive', false]]);
});

test('a staked card with a thin stock is left alone', async () => {
  const roster = [stock('META', 1), { ...stock('GOOGL', 3), volOk: false }];
  const cards = [{ i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko: 10n ** 9n, live: true }];
  const f = fake(cards);
  f.contract.getFight = async () => ({ amtA: 1n, amtB: 0n });
  const t = startRotation({ rounds: addr(9), key: KEY, roster: async () => roster, ko: koConfig({}), contract: f.contract, book: f.book, prep: async () => {},
    idleWindows: 0, firstMs: 0, everyMs: 3600000, log: () => {} });
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(t);
  assert.deepStrictEqual(f.sent, []);
});

test('idle swaps stop at maxPerHour', async () => {
  const roster = [stock('META', 1), stock('GOOGL', 3), stock('NVDA', 5), stock('SNDK', 7), stock('AAPL', 9), stock('AMZN', 11)];
  const cards = [{ i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko: 10n ** 9n, live: true }];
  const f = fake(cards);
  let added = 0;
  f.contract.addCard = Object.assign(async (...args) => { f.sent.push(['addCard', args.slice(0, -1)]); cards.push({ i: cards.length, A: '?' + added, B: '?' + added++, poolA: addr(0), poolB: addr(0), bo: 3, ko: 0n, live: true }); return { hash: '0x', wait: async () => ({}) }; },
    { estimateGas: async () => 100000n });
  const logs = [];
  const t = startRotation({ rounds: addr(9), key: KEY, roster: async () => roster, ko: koConfig({}), contract: f.contract, book: f.book, prep: async () => {},
    idleWindows: 0, maxPerHour: 1, firstMs: 0, everyMs: 30, log: (...a) => logs.push(a.join(' ')) });
  await new Promise((r) => setTimeout(r, 250));
  clearInterval(t);
  assert.strictEqual(f.sent.filter((x) => x[0] === 'setCardLive' && x[1][1] === false).length, 1, JSON.stringify(f.sent, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  assert.ok(logs.some((l) => /swaps in the last hour/.test(l)));
});

test('no swap while the keeper wallet is under its ETH reserve', async () => {
  const roster = [stock('META', 1), stock('GOOGL', 3), stock('NVDA', 5), stock('SNDK', 7)];
  const cards = [{ i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko: 10n ** 9n, live: true }];
  const f = fake(cards);
  const t = startRotation({ rounds: addr(9), key: KEY, roster: async () => roster, ko: koConfig({}), contract: f.contract, book: f.book, prep: async () => {},
    idleWindows: 0, firstMs: 0, everyMs: 3600000, log: () => {}, guard: { extrasOk: async () => false, spent() {} } });
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(t);
  assert.deepStrictEqual(f.sent, []);
});
