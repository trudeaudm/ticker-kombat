// node --test test/  — Top Backers / airdrop USDC scan against a fake Base JSON-RPC (no network).
// Base makes 5 blocks a second, so the contracts' first bets are millions of blocks back: the scan must find them.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-'));
delete process.env.ROUNDS; delete process.env.MARATHON; delete process.env.ARENA; delete process.env.ROUNDS_DRAIN;

const ROUNDS = '0x06ffab216e0245d12665a8b7a32c706057c92a41'; // the first deploy, retired
const ME = '0x00000000000000000000000000000000000000aa';
const LATEST = 40_000_000, DEPLOYED = LATEST - 6_000_000; // ~14 days of 200ms blocks
const BET_AT = DEPLOYED + 10, CLAIM_AT = DEPLOYED + 5_000;
const NOW = 1_800_000_000;
const hex = (n) => '0x' + BigInt(n).toString(16);
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const T_BACKED5 = '0x08361e36193139e0306347cfe6ee9e4701ec41a620b17deac31b488519aa0fcd';
const T_CLAIMED = '0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026';

let calls = { getLogs: 0, refused: 0 };
global.fetch = async (url, opts) => {
  const { id, method, params } = JSON.parse(opts.body);
  const out = (result) => ({ json: async () => ({ jsonrpc: '2.0', id, result }) });
  if (method === 'eth_getBlockByNumber') return out({ number: hex(LATEST), timestamp: hex(NOW) });
  if (method === 'eth_getCode') return out(params[0] === ROUNDS && parseInt(params[1], 16) >= DEPLOYED ? '0x6080' : '0x');
  if (method === 'eth_getLogs') {
    calls.getLogs++;
    const from = parseInt(params[0].fromBlock, 16), to = parseInt(params[0].toBlock, 16);
    if (to - from + 1 > 50_000) { calls.refused++; return { json: async () => ({ jsonrpc: '2.0', id, error: { message: 'range too large' } }) }; }
    const logs = [];
    const topic1 = '0x' + word(7), who = '0x' + ME.slice(2).padStart(64, '0');
    if (from <= BET_AT && BET_AT <= to) logs.push({ address: ROUNDS, topics: [T_BACKED5, topic1, who], data: '0x' + word(1) + word(5_000_000) + word(0) + word(0), blockNumber: hex(BET_AT), blockTimestamp: hex(NOW - 1_000_000), transactionHash: '0xbet' });
    if (from <= CLAIM_AT && CLAIM_AT <= to) logs.push({ address: ROUNDS, topics: [T_CLAIMED, topic1, who], data: '0x' + word(9_500_000), blockNumber: hex(CLAIM_AT), transactionHash: '0xclaim' });
    return out(logs);
  }
  throw new Error('unexpected ' + method);
};

test('finds bets placed millions of blocks back and dates them from the log timestamp', async () => {
  const lb = require('../leaderboard');
  await lb.scan();
  const s = lb.stats().get(ME);
  assert.ok(s, 'the old bet is on the board');
  assert.strictEqual(s.wagered, 5);
  assert.strictEqual(s.collected, 9.5);
  const { bets } = lb.betsOf(ME);
  assert.strictEqual(bets.length, 1);
  assert.strictEqual(bets[0].t, NOW - 1_000_000);
  assert.ok(calls.getLogs < 400, `scan used ${calls.getLogs} getLogs calls`);
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'leaderboard-start.json'), 'utf8'));
  assert.strictEqual(saved.block, DEPLOYED);
});
