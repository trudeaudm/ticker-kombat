// node --test test/  — the shared card book reads retired cards' details once and the loops skip them (no network).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const os = require('os');
const path = require('path');
const { ethers } = require('ethers');

const ROUNDS = '0x90e3f99a9151aee3f72a23651890991b74dbc8b2';
const MC = '0xca11bde05977b3631167028862be2a173976ca11';
const R = new ethers.Interface([
  'function cardCount() view returns (uint256)',
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function getBridges(uint256) view returns (address, address)',
]);
const M = new ethers.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);
const tick = (s) => ethers.hexlify(ethers.toUtf8Bytes(s)).padEnd(18, '0');
const live = [false, false, true, false, true, false];
const calls = { total: 0, getCard: 0, multicall: 0, bridges: 0 };
let multicallWorks = true;

function card(i) {
  return R.encodeFunctionResult('getCard', ['0x' + String(i + 1).repeat(40), '0x' + String(i + 2).repeat(40), tick('S' + i), tick('T' + i), live[i], 3, 10n ** 9n]);
}
function answer(to, data) {
  if (to.toLowerCase() === MC) {
    calls.multicall++;
    if (!multicallWorks) throw new Error('execution reverted');
    const [list] = M.decodeFunctionData('aggregate3', data);
    return M.encodeFunctionResult('aggregate3', [list.map((x) => [true, card(Number(R.decodeFunctionData('getCard', x.callData)[0]))])]);
  }
  const tx = R.parseTransaction({ data });
  if (tx.name === 'cardCount') return R.encodeFunctionResult('cardCount', [live.length]);
  if (tx.name === 'getCard') { calls.getCard++; return card(Number(tx.args[0])); }
  if (tx.name === 'getBridges') { calls.bridges++; return R.encodeFunctionResult('getBridges', [ethers.ZeroAddress, '0x' + '9'.repeat(40)]); }
  throw new Error('unexpected ' + tx.name);
}

let srv, url;
test.before(async () => {
  srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const one = (m) => {
        calls.total++;
        try {
          if (m.method === 'eth_call') return { jsonrpc: '2.0', id: m.id, result: answer(m.params[0].to, m.params[0].data) };
          return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: m.method } };
        } catch (e) { return { jsonrpc: '2.0', id: m.id, error: { code: 3, message: e.message, data: '0x' } }; }
      };
      const m = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(m) ? m.map(one) : one(m)));
    });
  }).listen(0);
  await new Promise((r) => srv.once('listening', r));
  url = `http://127.0.0.1:${srv.address().port}`;
});
test.after(() => srv.close());

test('one call refreshes every card; details and bridges are read once', async () => {
  const { cardBook, _reset } = require('../keeper/cards');
  _reset();
  const prov = new ethers.JsonRpcProvider(url, 8453, { staticNetwork: true });
  const book = cardBook(ROUNDS, prov, { ttlMs: 60000 });
  assert.deepStrictEqual((await book.live()).map((x) => x.i), [2, 4]);
  assert.strictEqual(calls.getCard, 0, 'getCard went through the multicall');
  assert.strictEqual(calls.multicall, 1);
  const before = calls.total;
  await book.all(); await book.live();
  assert.strictEqual(calls.total, before, 'cached within the TTL');
  live[2] = false; live[5] = true; // rotation: card 2 out, card 5 in
  book.invalidate();
  const now = await book.live();
  assert.deepStrictEqual(now.map((x) => x.i), [4, 5]);
  assert.strictEqual(now[1].A, 'S5');
  assert.deepStrictEqual(await book.bridges(5), [null, '0x' + '9'.repeat(40)]);
  await book.bridges(5);
  assert.strictEqual(calls.bridges, 1, 'bridges never change, read once');
  assert.strictEqual(cardBook(ROUNDS, prov), book, 'one shared book per contract');
});

test('falls back to one-by-one reads when the multicall fails', async () => {
  const { cardBook, _reset } = require('../keeper/cards');
  _reset();
  multicallWorks = false;
  const book = cardBook(ROUNDS, new ethers.JsonRpcProvider(url, 8453, { staticNetwork: true }));
  const g0 = calls.getCard;
  assert.strictEqual((await book.all()).length, live.length);
  assert.strictEqual(calls.getCard - g0, live.length);
  multicallWorks = true;
});

test('the fight recorder only looks at live cards', async () => {
  process.env.DATA_DIR = path.join(os.tmpdir(), 'tk-cards-test-' + process.pid);
  const { startRecords } = require('../keeper/records');
  const seen = [];
  const contract = {
    status: async (card) => { seen.push(card); return { id: (BigInt(card) << 64n) | 1n }; },
    getFight: async () => ({ amtA: 0n, amtB: 0n, result: 0n }),
  };
  const book = { live: async () => [{ i: 4 }, { i: 5 }], bridges: async () => [null, null] };
  const t = startRecords({ rounds: ROUNDS, provider: {}, contract, book, everyMs: 3600000, log: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  clearInterval(t);
  assert.deepStrictEqual(seen, [4, 5]);
});
