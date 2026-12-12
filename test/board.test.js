// node --test test/board.test.js: the shared fight board (keeper/board.js) answers every loop from one Multicall3
// call per read, and the keeper's stoppage pass asks for fights only in a scoring minute.
const test = require('node:test');
const assert = require('node:assert');
const { ethers } = require('ethers');

const ROUNDS = '0x' + '1'.repeat(40);
const MC = new ethers.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])',
  'function getCurrentBlockTimestamp() view returns (uint256)',
  'function getBlockNumber() view returns (uint256)',
]);
const R = new ethers.Interface([
  'function dueRounds() view returns (uint256[])',
  'function status(uint256) view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
]);

// a provider that only understands Multicall3.aggregate3 over the views above; counts eth_calls
function fakeChain({ now = 1000, bells = { 0: 1000, 1: 5000 }, due = [] } = {}) {
  const st = { calls: 0, inner: [] };
  const fight = (id) => [5n, 5n, 5n, 5n, 0, 0, 0, 0, 0, false, BigInt(bells[Number(id >> 64n)] || 0), 0n, 0n];
  const answer = (data) => {
    const sel = data.slice(0, 10);
    if (sel === MC.getFunction('getCurrentBlockTimestamp').selector) return MC.encodeFunctionResult('getCurrentBlockTimestamp', [now]);
    if (sel === MC.getFunction('getBlockNumber').selector) return MC.encodeFunctionResult('getBlockNumber', [777]);
    const d = R.parseTransaction({ data });
    st.inner.push(d.name);
    if (d.name === 'dueRounds') return R.encodeFunctionResult('dueRounds', [due]);
    if (d.name === 'status') { const i = d.args[0]; return R.encodeFunctionResult('status', [(i << 64n) | 3n, bells[Number(i)], true, 1, 1]); }
    if (d.name === 'getFight') return R.encodeFunctionResult('getFight', [fight(d.args[0])]);
    throw new Error('unknown');
  };
  const provider = {
    provider: null,
    async call(tx) {
      st.calls++;
      const d = MC.parseTransaction({ data: tx.data });
      return MC.encodeFunctionResult('aggregate3', [d.args[0].map((c) => [true, answer(c.callData)])]);
    },
  };
  provider.provider = provider;
  return { provider, st };
}
const book = { live: async () => [{ i: 0, bo: 3, ko: 10n ** 9n, A: 'A', B: 'B' }, { i: 1, bo: 3, ko: 10n ** 9n, A: 'C', B: 'D' }], bridges: async () => [null, null] };

test('one call reads due rounds, chain time and every card; repeat reads within maxAge are free', async () => {
  const { fightBoard, _reset } = require('../keeper/board');
  _reset();
  const { provider, st } = fakeChain({ due: [42n] });
  const b = fightBoard(ROUNDS, provider, { book });
  const s = await b.read();
  assert.equal(st.calls, 1);
  assert.deepEqual(s.due, [42n]);
  assert.equal(s.now, 1000);
  assert.equal(s.block, 777);
  assert.deepEqual(s.cards.map((k) => k.status.id), [3n, (1n << 64n) | 3n]);
  await Promise.all([b.read({ maxAgeMs: 5000 }), b.read({ maxAgeMs: 5000 })]);
  assert.equal(st.calls, 1);
  const fm = await b.fights([3n, (1n << 64n) | 3n]);
  assert.equal(st.calls, 2); // both fights in one call
  assert.equal(fm.get('3').amtA, 5n);
  await b.fight(3n, { maxAgeMs: 5000 });
  assert.equal(st.calls, 2);
  b.invalidate();
  await b.read();
  assert.equal(st.calls, 3);
});

test('the keeper stoppage pass asks for fights only for cards in a scoring minute', async () => {
  const { fightBoard, _reset } = require('../keeper/board');
  const { checkStoppages } = require('../keeper/stoppage');
  _reset();
  // card 0's first round started 21s ago (scoring), card 1's bell is far ahead
  const { provider, st } = fakeChain({ now: 1021 });
  const b = fightBoard(ROUNDS, provider, { book });
  const asked = [];
  const stoppage = async () => ({ hash: '0x', wait: async () => {} });
  stoppage.staticCall = async (id, sec) => { asked.push([id, Number(sec)]); throw Object.assign(new Error('NoStoppage'), { code: 'CALL_EXCEPTION' }); };
  const contract = { stoppage };
  await checkStoppages({ contract, provider, book, state: new Map(), log: () => {}, board: b });
  assert.deepEqual(asked, [[3n, 20]]);
  assert.deepEqual(st.inner.filter((x) => x === 'getFight').length, 1); // only card 0's fight was read
  assert.equal(st.calls, 2);
  // between rounds nothing but the shared status read
  _reset();
  const q = fakeChain({ now: 1090 });
  await checkStoppages({ contract, provider: q.provider, book, state: new Map(), log: () => {}, board: fightBoard(ROUNDS, q.provider, { book }) });
  assert.equal(q.st.calls, 1);
});

test('rpcstats counts per part and method, splitting eth_call by function name', () => {
  const RS = require('../rpcstats');
  process.env.BASE_RPC = 'https://base-mainnet.example.com/v2/key';
  RS.nameSelectors(R);
  RS.note(process.env.BASE_RPC, 'keeper', 'eth_call', 1, [{ to: ROUNDS, data: R.encodeFunctionData('dueRounds') }]);
  RS.note('https://mainnet.base.org', 'leaderboard', 'eth_getLogs', 2);
  const s = RS.stats();
  assert.equal(s.alchemy.byMethod['eth_call dueRounds'], 1);
  assert.equal(s.public.byWho.leaderboard, 2);
});

test('fight watch: due times from the fight, and a missed bet is found by the backup sweep', async () => {
  const { dueAt, fightWatch, _reset } = require('../keeper/watch');
  const f = (o) => ({ amtA: 5n, amtB: 5n, round: 0n, result: 0n, bell: 1000n, ...o });
  assert.equal(dueAt(f({})), 1060); // round 1 ends a minute after the bell
  assert.equal(dueAt(f({ round: 1n })), 1180); // round 2: a 2-minute cycle later
  assert.equal(dueAt(f({ amtB: 0n })), 1000); // one-sided: refunded at the bell
  assert.equal(dueAt(f({ result: 1n })), null);
  assert.equal(dueAt(f({ amtA: 0n, amtB: 0n })), null);
  _reset();
  let stakedNow = false, reads = 0;
  const board = {
    book: { invalidate() {}, setTtl() {} }, invalidate() {}, peek() { return null; },
    async read() { reads++; return { at: Date.now(), now: 1010, block: 1, due: [], cards: [{ i: 0, status: { id: 7n, bell: 1000 } }] }; },
    async fights(ids) { return new Map(ids.map((k) => [String(k), stakedNow ? f({}) : f({ amtA: 0n, amtB: 0n })])); },
  };
  const W = fightWatch('0x' + '3'.repeat(40), board, { sweepMs: 300, socket: false, log: () => {} });
  try {
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(W.staked().length, 0);
    stakedNow = true; // a bet whose event never arrived
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual(W.staked().map((x) => x.id), [7n]);
    assert.ok(reads >= 2);
  } finally { W.stop(); }
});
