// node --test test/  — My Wagers lookup against a fake Base JSON-RPC (no network).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { ethers } = require('ethers');

const ROUNDS = '0x4a19b861cd2f99fc9662d8154340bb337ef588ed';
const OLD_ROUNDS = '0x06ffab216e0245d12665a8b7a32c706057c92a41';
const MAR = '0xa6f810a42b577e76ffb2f0e9542c2223b18232b7';
const ME = '0x00000000000000000000000000000000000000aa';
const fid = (card, i) => (BigInt(card) << 64n) | BigInt(i);
const tick = (s) => ethers.hexlify(ethers.toUtf8Bytes(s)).padEnd(18, '0');

const R = new ethers.Interface([
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function resultOf(uint256) view returns (uint8)',
  'function claimable(uint256, address) view returns (uint256)',
  'function claimed(uint256, address) view returns (bool)',
  'function settledAt(uint256) view returns (uint64)',
  'event RoundDone(uint256 indexed id, uint8 round, int256 scoreA, int256 scoreB, uint8 winsA, uint8 winsB)',
  'function getTrack(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore, uint64 sigma, bool live)',
  'function races(uint256) view returns (uint64 start, uint64 end, uint64 close, uint64 sigma, uint8 stage, uint8 result, uint128 stakeA, uint128 stakeB, uint128 ticketsA, uint128 ticketsB, int256 scoreA, int256 scoreB)',
  'function raceTimes(uint256) view returns (uint256 start, uint256 end, uint256 close)',
]);
const now = Math.floor(Date.now() / 1000);
// fights: won (bo3, KO), lost, refund (old contract, claim by hand), live; plus one marathon race
const F = {
  [ROUNDS + fid(0, 5)]: { res: 1, ko: true, winsA: 2, winsB: 0, round: 2, bell: now - 900, claimable: 1940000n, claimed: false },
  [ROUNDS + fid(1, 7)]: { res: 2, ko: false, winsA: 1, winsB: 2, round: 3, bell: now - 1800, claimable: 0n, claimed: false },
  [OLD_ROUNDS + fid(0, 2)]: { res: 3, ko: false, winsA: 0, winsB: 0, round: 0, bell: now - 9000, claimable: 500000n, claimed: false },
  [MAR + fid(0, 40)]: { res: 2, claimable: 0n },
  [ROUNDS + fid(2, 9)]: { res: 0, ko: false, winsA: 1, winsB: 0, round: 1, bell: now - 100, claimable: 0n, claimed: false },
};
function answer(to, data) {
  const tx = R.parseTransaction({ data });
  const a = tx.args, key = to.toLowerCase() + (a[0] !== undefined ? BigInt(a[0]) : '');
  const f = F[key] || {};
  switch (tx.name) {
    case 'getCard': return R.encodeFunctionResult('getCard', ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40), tick(['META', 'NVDA', 'SPCX'][Number(a[0])]), tick(['GOOGL', 'SNDK', 'AAPL'][Number(a[0])]), true, Number(a[0]) === 2 ? 1 : 3, 10n ** 10n]);
    case 'getFight': return R.encodeFunctionResult('getFight', [[3000000n, 1000000n, 3000000n, 1000000n, f.round, 0, f.winsA, f.winsB, f.res === 3 ? 0 : f.res, f.ko, f.bell, 0, 0]]);
    case 'resultOf': return R.encodeFunctionResult('resultOf', [f.res ?? 0]);
    case 'claimable': return R.encodeFunctionResult('claimable', [f.claimable ?? 0n]);
    case 'claimed': return R.encodeFunctionResult('claimed', [to.toLowerCase() === MAR ? true : f.claimed ?? false]);
    case 'settledAt': return R.encodeFunctionResult('settledAt', [now - 600]);
    case 'getTrack': return R.encodeFunctionResult('getTrack', ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40), tick('META'), tick('GOOGL'), 3600, 0, 3000, 600, 900, 1000, true]);
    case 'races': return R.encodeFunctionResult('races', [now - 5000, now - 2000, now - 2900, 1000, 4, 2, 2000000n, 3000000n, 2000000n, 3000000n, -1200000000n, 3400000000n]);
    case 'raceTimes': return R.encodeFunctionResult('raceTimes', [now - 5000, now - 2000, now - 2900]);
  }
  throw new Error('unexpected ' + tx.name);
}
function roundLogs(filter) {
  const id = BigInt(filter.topics[1]);
  if (filter.address.toLowerCase() !== ROUNDS || id !== fid(0, 5)) return [];
  return [[0, 4000000000n, -1000000000n, 1, 0], [1, 9000000000n, 0n, 2, 0]].map(([r, a, b, wa, wb], i) => {
    const ev = R.encodeEventLog('RoundDone', [id, r, a, b, wa, wb]);
    return { address: ROUNDS, topics: ev.topics, data: ev.data, blockNumber: '0x64', blockHash: '0x' + '0'.repeat(64), transactionHash: '0x' + '0'.repeat(64), transactionIndex: '0x0', logIndex: '0x' + i.toString(16), removed: false };
  });
}

test('lists every fight with outcome, rounds and what is owed', async () => {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const one = (m) => {
        try {
          if (m.method === 'eth_call') return { jsonrpc: '2.0', id: m.id, result: answer(m.params[0].to, m.params[0].data) };
          if (m.method === 'eth_getLogs') return { jsonrpc: '2.0', id: m.id, result: roundLogs(m.params[0]) };
          if (m.method === 'eth_chainId') return { jsonrpc: '2.0', id: m.id, result: '0x2105' };
          if (m.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: m.id, result: '0x1000' };
          return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: m.method } };
        } catch (e) { return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: e.message } }; }
      };
      const m = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(m) ? m.map(one) : one(m)));
    });
  }).listen(0);
  await new Promise((r) => srv.once('listening', r));
  const W = require('../wagers');
  W._setProvider(new ethers.JsonRpcProvider('http://127.0.0.1:' + srv.address().port, 8453, { staticNetwork: true }));
  const bets = [
    { c: ROUNDS, kind: 'rounds', id: fid(0, 5).toString(), side: 0, amt: 1, at: 100, t: now - 1000, tx: '0xaa' },
    { c: ROUNDS, kind: 'rounds', id: fid(1, 7).toString(), side: 0, amt: 2, at: 90, t: now - 2000, tx: '0xbb' },
    { c: OLD_ROUNDS, kind: 'rounds', id: fid(0, 2).toString(), side: 1, amt: 0.5, at: 50, t: now - 9500, tx: '0xcc' },
    { c: ROUNDS, kind: 'rounds', id: fid(2, 9).toString(), side: 1, amt: 0.1, at: 200, t: now - 200, tx: '0xdd' },
    { c: MAR, kind: 'marathon', id: fid(0, 40).toString(), side: 1, amt: 3, at: 80, t: now - 6000, tx: '0xee' },
  ];
  const out = await W.wagersOf(ME, {
    betsOf: () => ({ bets, updated: 1 }),
    claimsOf: () => new Map([[MAR + ':' + fid(0, 40), 4.85]]),
    records: [{ id: fid(0, 5).toString(), contract: ROUNDS, file: '0-5.json' }],
  });
  srv.close();
  if (process.env.WAGERS_DUMP) require('fs').writeFileSync(process.env.WAGERS_DUMP, JSON.stringify(out));
  const by = Object.fromEntries(out.wagers.map((w) => [w.contract.slice(0, 6) + ':' + w.index + ':' + w.kind, w]));
  const win = by['0x4a19:5:rounds'];
  assert.equal(win.outcome, 'won');
  assert.equal(win.A, 'META');
  assert.equal(win.ko, true);
  assert.equal(win.claimable, 1.94);
  assert.equal(win.net, 0.94);
  assert.equal(win.rounds.length, 2);
  assert.equal(win.rounds[0].scoreA, 0.004);
  assert.equal(win.record, '0-5.json');
  assert.ok(win.autoSendAt > now);
  assert.equal(by['0x4a19:7:rounds'].outcome, 'lost');
  assert.equal(by['0x4a19:7:rounds'].net, -2);
  const ref = by['0x06ff:2:rounds'];
  assert.equal(ref.outcome, 'refund');
  assert.equal(ref.autoPay, false);
  assert.equal(ref.liveContract, false);
  assert.equal(ref.claimable, 0.5);
  assert.equal(by['0x4a19:9:rounds'].outcome, 'live');
  const race = by['0xa6f8:40:marathon'];
  assert.equal(race.outcome, 'won');
  assert.equal(race.returned, 4.85);
  assert.equal(race.claimed, true);
  assert.equal(race.retB, 0.0034);
  assert.equal(out.totals.fights, 5);
  assert.equal(out.totals.open, 1);
  assert.equal(out.totals.toCollect, 2.44);
  assert.equal(out.wagers[0].index, 9); // newest first
});
