// node --test test/  — a stopped fight's info and stopped-round score (keeper/stopinfo.js), and the arena's
// "would the contract stop it?" check on a fight the keeper already stopped (keeper/stoppage.js), on a fake Base RPC.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { ethers } = require('ethers');

const ROUNDS = '0xbafdca1211f86f955b56ceaa56093136c82e9d3f';
const PA = '0x' + 'a'.repeat(40), PB = '0x' + 'b'.repeat(40);
const STOCK = '0x' + '5'.repeat(40), USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BELL = 1796751600, HEAD = BELL + 40, ID = (12n << 64n) | 0n;

const I = new ethers.Interface([
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function getBridges(uint256) view returns (address, address)',
  'function finishKind(uint256) view returns (uint8)',
  'function stoppage(uint256 id, uint256 sec)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'event Stoppage(uint256 indexed id, uint8 round, uint8 kind, uint8 second, uint8 loser)',
]);
// NVDA (A) jumps 125 ticks at second 31; ANT (B) slides 126 ticks at second 10
const tickAt = (pool, t) => (pool === PA ? (t >= BELL + 31 ? 125 : 0) : (t >= BELL + 10 ? -126 : 0));
const cum = (pool, t) => { let s = 0; for (let x = BELL - 100; x < t; x++) s += tickAt(pool, x); return BigInt(s); };

function server(state) {
  const answer = (to, data) => {
    const tx = I.parseTransaction({ data });
    to = to.toLowerCase();
    if (to === PA || to === PB) {
      if (tx.name === 'token0') return I.encodeFunctionResult('token0', [STOCK]);
      if (tx.name === 'token1') return I.encodeFunctionResult('token1', [USDC]);
      if (tx.name === 'observe') return I.encodeFunctionResult('observe', [tx.args[0].map((ago) => cum(to, HEAD - Number(ago))), tx.args[0].map(() => 0n)]);
    }
    switch (tx.name) {
      case 'getFight': return I.encodeFunctionResult('getFight', [[100000n, 100000n, 100000n, 100000n, 1, 0, 0, 0, state.result, state.result !== 0, BELL, 0, 0]]);
      case 'getCard': return I.encodeFunctionResult('getCard', [PA, PB, ethers.encodeBytes32String('NVDA').slice(0, 18), ethers.encodeBytes32String('ANT').slice(0, 18), true, 3, 2000000000n]);
      case 'getBridges': return I.encodeFunctionResult('getBridges', [ethers.ZeroAddress, ethers.ZeroAddress]);
      case 'finishKind': return I.encodeFunctionResult('finishKind', [state.result ? 1 : 0]);
      case 'stoppage': throw Object.assign(new Error('execution reverted'), { revert: true }); // NoStoppage: the fight is over
    }
    throw new Error('unexpected ' + tx.name);
  };
  const log = () => {
    const ev = I.encodeEventLog('Stoppage', [ID, 1, 1, 35, 2]);
    return { address: ROUNDS, topics: ev.topics, data: ev.data, blockNumber: '0xff0', blockHash: '0x' + '0'.repeat(64), transactionHash: '0x' + 'c'.repeat(64), transactionIndex: '0x0', logIndex: '0x0', removed: false };
  };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const one = (m) => {
        try {
          if (m.method === 'eth_call') return { jsonrpc: '2.0', id: m.id, result: answer(m.params[0].to, m.params[0].data) };
          if (m.method === 'eth_getLogs') return { jsonrpc: '2.0', id: m.id, result: state.result ? [log()] : [] };
          if (m.method === 'eth_chainId') return { jsonrpc: '2.0', id: m.id, result: '0x2105' };
          if (m.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: m.id, result: '0x1000' };
          if (m.method === 'eth_getBlockByNumber') return { jsonrpc: '2.0', id: m.id, result: { number: '0x1000', timestamp: '0x' + HEAD.toString(16), hash: '0x' + '1'.repeat(64), parentHash: '0x' + '2'.repeat(64), transactions: [], gasLimit: '0x1', gasUsed: '0x0', miner: ethers.ZeroAddress, extraData: '0x', difficulty: '0x0', nonce: '0x0000000000000000', baseFeePerGas: '0x1' } };
          return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: m.method } };
        } catch (e) { return { jsonrpc: '2.0', id: m.id, error: { code: 3, message: 'execution reverted', data: '0x' } }; }
      };
      const m = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(m) ? m.map(one) : one(m)));
    });
  }).listen(0);
  return srv;
}

test('a stopped fight: kind, second, loser and the stopped round scored the contract way', async () => {
  const state = { result: 1 };
  const srv = server(state);
  await new Promise((r) => srv.once('listening', r));
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:' + srv.address().port, 8453, { staticNetwork: true });
  const { fightStop } = require('../keeper/stopinfo');
  const st = await fightStop({ rounds: ROUNDS, provider, id: ID.toString() });
  assert.equal(st.result, 1);
  assert.equal(st.winner, 'a');
  assert.equal(st.kind, 'ko');
  assert.equal(st.round, 1);
  assert.equal(st.second, 35);
  assert.equal(st.loser, 'b');
  // A: 0 at the start, 125 ticks over seconds 31..35 -> +1.25%; B: 0 at the start, -126 by then -> -1.26%
  assert.ok(Math.abs(st.score.a - 0.0125) < 1e-9, String(st.score.a));
  assert.ok(Math.abs(st.score.b + 0.0126) < 1e-9, String(st.score.b));

  // the arena's check after the keeper already stopped it: yes, not "still standing"
  const { wouldStop } = require('../keeper/stoppage');
  assert.equal(await wouldStop(ROUNDS, provider, ID.toString(), 35), true);
  srv.close();
});

test('a stop right after the bell: first second against the stop second, not overlapping 5s windows', async () => {
  const srv = server({ result: 1 });
  await new Promise((r) => srv.once('listening', r));
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:' + srv.address().port, 8453, { staticNetwork: true });
  const { scoreTo } = require('../keeper/stopinfo');
  const c = new ethers.Contract(ROUNDS, I, provider);
  const head = { number: 0x1000, timestamp: HEAD };
  // B slides 126 ticks at second 10; start the "round" 8s before that so a stop at second 8 sees the whole drop
  const s = await scoreTo({ c, provider, card: 12n, start: BELL + 2, sec: 8, head });
  assert.ok(Math.abs(s.b + 0.0126) < 1e-9, String(s.b)); // full -1.26% at the stop second (old 5s windows gave -0.504%)
  assert.equal(s.a, 0);
  srv.close();
});

test('the numbers the contract stopped it on: a one-hit swing in whole ticks against the line', async () => {
  const srv = server({ result: 1 });
  await new Promise((r) => srv.once('listening', r));
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:' + srv.address().port, 8453, { staticNetwork: true });
  const { stopCall } = require('../keeper/stopinfo');
  const c = new ethers.Contract(ROUNDS, I, provider);
  const call = await stopCall({ c, provider, card: 12n, start: BELL, sec: 12, head: { number: 0x1000, timestamp: HEAD } });
  assert.equal(call.kind, 'out');
  assert.equal(call.who, 'b');
  assert.equal(call.s, 10);
  assert.equal(call.swing, 126); // ANT fell 126 ticks in a second
  assert.equal(call.line, 15); // 75% of a 20-tick KO
  srv.close();
});

test('a fight still on: no stop info; the would-stop check falls through to the contract', async () => {
  const state = { result: 0 };
  const srv = server(state);
  await new Promise((r) => srv.once('listening', r));
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:' + srv.address().port, 8453, { staticNetwork: true });
  const { fightStop } = require('../keeper/stopinfo');
  const st = await fightStop({ rounds: ROUNDS, provider, id: ((13n << 64n) | 0n).toString() });
  assert.deepEqual(st, { result: 0 });
  const { wouldStop } = require('../keeper/stoppage');
  assert.equal(await wouldStop(ROUNDS, provider, ((13n << 64n) | 0n).toString(), 20), false); // stoppage() reverts: no
  srv.close();
});

test('knockdown scan: from= skips knockdowns before that second, KO on the lead still checked', () => {
  const KD = require('../web/knockdown');
  const ko = 2e9; // 0.20% = 20 ticks
  const lead = Array(30).fill(0);
  for (let i = 3; i < 30; i++) lead[i] = -16; // a 16-tick drop against A at second 3: a one-hit KO (75% of 20 = 15)
  assert.equal(KD.scan(lead, ko).end.kind, 'out');
  assert.equal(KD.scan(lead, ko, { from: 6 }).end, null); // the contract said no: keep watching from a later second
  const big = lead.map((v, i) => (i >= 6 ? -16 - (i - 5) * 2 : v)); // then the lead slides away 2 ticks a second: KO on the lead
  const r = KD.scan(big, ko, { from: 6, lko: true });
  assert.equal(r.end && r.end.kind, 'ko');
  assert.equal(KD.scan(lead, ko, { one: 0, kd: 0 }).end, null); // 0 turns a rule off, as in the contract
});
