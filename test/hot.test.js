// node --test test/*.test.js  — David's activity floors (Dec 6 2026) and the hot fight: the two stocks with the most
// trades and dollar volume in the last 5 minutes get a fifth card of their own. No network.
const test = require('node:test');
const assert = require('node:assert');
const { activityConfig, fightable, mainBusy } = require('../activity');
const { startRotation, koConfig, hotRank, hotConfig, hotInfo } = require('../keeper/rotate');

test('activity floors: 150/h, or 100/h with 25 in 5 min; main 360/h, or 250/h with 30 in 5 min', () => {
  const cfg = activityConfig({});
  assert.ok(fightable(cfg, 150, 0));
  assert.ok(!fightable(cfg, 149, 24));
  assert.ok(fightable(cfg, 100, 25));
  assert.ok(!fightable(cfg, 99, 60));
  assert.ok(mainBusy(cfg, 360, 0));
  assert.ok(!mainBusy(cfg, 359, 29));
  assert.ok(mainBusy(cfg, 250, 30));
  assert.ok(!mainBusy(cfg, 249, 50));
  const env = activityConfig({ MIN_TX1H: '200', MIN_TX5M: '0' });
  assert.strictEqual(env.minTx1h, 200);
  assert.ok(fightable(env, 100, 0));
});

const KEY = '0x' + '11'.repeat(32);
const addr = (n) => '0x' + String(n).repeat(40);
const stock = (t, n, tx5, vol5, tier = 'main') => ({ t, addr: addr(n), pair: addr(n + 1), tier, tx1h: 500, tx5, vol5, liq: 1e6 });

test('hot rank: trades and dollar volume together pick the top two; wildcard unless both are main', () => {
  const r = hotRank([stock('META', 1, 10, 5000), stock('NVDA', 3, 60, 90000), stock('SNDK', 5, 50, 20000), stock('AAPL', 7, 5, 90000), { ...stock('TSLA', 8, 99, 99999), tier: 'none' }]);
  assert.deepStrictEqual([r.A.t, r.B.t], ['NVDA', 'AAPL']); // NVDA 1+1; AAPL .08+1 beats SNDK .83+.22
  assert.strictEqual(r.bo, 3);
  assert.strictEqual(hotRank([stock('NVDA', 3, 60, 9e4), stock('SNDK', 5, 50, 2e4, 'wild')]).bo, 1);
  assert.strictEqual(hotRank([stock('NVDA', 3, 60, 9e4)]), null);
  assert.strictEqual(hotConfig({ HOT_FIGHT: 'off' }), null);
  assert.strictEqual(hotConfig({}).minLive, 5);
});

function fake(cards, max) {
  const sent = [];
  const tx = (name) => ({ hash: '0x' + name, wait: async () => ({}) });
  const fn = (name, ret) => Object.assign(async (...args) => { sent.push([name, args.slice(0, -1)]); if (ret) ret(args); return tx(name); }, { estimateGas: async () => 100000n });
  const contract = {
    curator: async () => '0x0000000000000000000000000000000000000001',
    owner: async () => require('ethers').computeAddress(KEY),
    maxLive: async () => BigInt(max),
    cardCount: async () => BigInt(cards.length),
    current: async () => [1n, 1000n],
    getFight: async () => ({ amtA: 0n, amtB: 0n }),
    setCardLive: fn('setCardLive', ([i, on]) => { cards[Number(i)].live = on; }),
    addCard: fn('addCard', ([sa, pa, sb, pb, ta, tb, bo, ko]) => {
      const t = (h) => require('ethers').toUtf8String(h).replace(/\0+$/, '');
      cards.push({ i: cards.length, A: t(ta), B: t(tb), poolA: pa, poolB: pb, bo, ko, live: true });
    }),
    addCardVia: fn('addCardVia'),
  };
  const book = { all: async () => cards.map((x) => ({ ...x })), live: async () => cards.filter((x) => x.live), bridges: async () => [null, null], invalidate() {} };
  return { contract, book, sent };
}
const regular = () => [
  { i: 0, A: 'META', B: 'GOOGL', poolA: addr(2), poolB: addr(4), bo: 3, ko: 10n ** 9n, live: true },
];
async function run(cards, roster, max, opts = {}, ms = 150) {
  const f = fake(cards, max);
  if (opts.staked) f.contract.getFight = async () => ({ amtA: 1n, amtB: 0n });
  const logs = [];
  const t = startRotation({ rounds: addr(9), key: KEY, roster: async () => roster, ko: koConfig({}), contract: f.contract, book: f.book, prep: async () => {},
    idleWindows: 99, afterFights: 0, firstMs: 0, everyMs: opts.everyMs || 3600000, guard: null, hot: { minLive: 2, confirm: opts.confirm || 1, maxPerHour: 4 }, log: (...a) => logs.push(a.join(' ')) });
  await new Promise((r) => setTimeout(r, ms));
  clearInterval(t);
  assert.ok(!logs.some((l) => /error/.test(l)), logs.join('\n'));
  return { sent: f.sent, logs };
}

test('the hot fight fills its own slot with the hottest pair, even one that is already on a card', async () => {
  const roster = [stock('META', 1, 80, 9e4), stock('GOOGL', 3, 70, 8e4), stock('NVDA', 5, 5, 1e3), stock('SNDK', 7, 4, 1e3)];
  const cards = regular();
  const { sent } = await run(cards, roster, 2);
  assert.deepStrictEqual(sent.map((x) => x[0]), ['addCard']);
  assert.strictEqual(cards[1].A + '/' + cards[1].B, 'META/GOOGL');
  assert.strictEqual(hotInfo().card, 1);
});

test('the hot card changes to a hotter pair once its fight has no stakes, and never with stakes', async () => {
  const roster = [stock('META', 1, 5, 1e3), stock('GOOGL', 3, 4, 1e3), stock('NVDA', 5, 80, 9e4), stock('SNDK', 7, 70, 8e4)];
  const mk = () => [...regular(), { i: 1, A: 'META', B: 'AAPL', poolA: addr(2), poolB: addr(8), bo: 3, ko: 10n ** 9n, live: true }];
  // with no saved hot card and every slot full, the newest card is adopted as the hot one, then moves to NVDA/SNDK
  const cards = mk();
  const { sent } = await run(cards, roster, 2);
  assert.deepStrictEqual(sent.map((x) => [x[0], x[1][0]]), [['setCardLive', 1], ['addCard', addr(5)]]);
  assert.strictEqual(hotInfo().card, 2);
  assert.ok(cards[0].live, 'the regular card stays');
  const busy = await run(mk(), roster, 2, { staked: true });
  assert.deepStrictEqual(busy.sent, []);
});

test('no hot fight while the contract allows fewer live cards than HOT_MIN_LIVE', async () => {
  const roster = [stock('META', 1, 80, 9e4), stock('GOOGL', 3, 70, 8e4), stock('NVDA', 5, 5, 1e3), stock('SNDK', 7, 4, 1e3)];
  const { sent, logs } = await run(regular(), roster, 1);
  assert.deepStrictEqual(sent, []);
  assert.ok(logs.some((l) => /hot fight waits/.test(l)));
});

test('a new leader must hold for HOT_CONFIRM checks before the hot card changes', async () => {
  const roster = [stock('META', 1, 5, 1e3), stock('GOOGL', 3, 4, 1e3), stock('NVDA', 5, 80, 9e4), stock('SNDK', 7, 70, 8e4)];
  const cards = [...regular(), { i: 1, A: 'META', B: 'AAPL', poolA: addr(2), poolB: addr(8), bo: 3, ko: 10n ** 9n, live: true }];
  const once = await run(cards, roster, 2, { confirm: 3 }, 60);
  assert.deepStrictEqual(once.sent, []);
});
