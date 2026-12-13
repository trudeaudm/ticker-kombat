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
const T_SETTLED = '0xcf6e67be3c184887fc081d3b000ac881f96e89e6fe97a5d86c58e8bbc2bb9e78';
const YOU = '0x00000000000000000000000000000000000000bb';
const SOLO_AT = DEPLOYED + 6_000, REFUND_AT = DEPLOYED + 7_000;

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
    const at = (b, l) => { if (from <= b && b <= to) logs.push({ blockNumber: hex(b), transactionHash: '0x' + b.toString(16), address: ROUNDS, ...l }); };
    const pad = (a) => '0x' + a.slice(2).padStart(64, '0');
    // fight 7: YOU on side B too, settled A won -> counts
    at(BET_AT + 1, { topics: [T_BACKED5, topic1, pad(YOU)], data: '0x' + word(0) + word(5_000_000) + word(0) + word(0) });
    at(CLAIM_AT - 1, { topics: [T_SETTLED, topic1], data: '0x' + word(1) + word(0) });
    // fight 8: ME alone, settled with a winner (should never happen, but one-sided never counts)
    const t8 = '0x' + word(8);
    at(SOLO_AT, { topics: [T_BACKED5, t8, who], data: '0x' + word(0) + word(3_000_000) + word(0) + word(0) });
    at(SOLO_AT + 1, { topics: [T_SETTLED, t8], data: '0x' + word(1) + word(0) });
    // fight 9: both sides, refunded -> the refund doesn't count
    const t9 = '0x' + word(9);
    at(REFUND_AT, { topics: [T_BACKED5, t9, who], data: '0x' + word(0) + word(2_000_000) + word(0) + word(0) });
    at(REFUND_AT + 1, { topics: [T_BACKED5, t9, pad(YOU)], data: '0x' + word(1) + word(2_000_000) + word(0) + word(0) });
    at(REFUND_AT + 2, { topics: [T_SETTLED, t9], data: '0x' + word(3) + word(0) });
    at(REFUND_AT + 3, { topics: [T_CLAIMED, t9, who], data: '0x' + word(2_000_000) });
    return out(logs);
  }
  throw new Error('unexpected ' + method);
};

test('finds bets placed millions of blocks back and dates them from the log timestamp', async () => {
  const lb = require('../leaderboard');
  await lb.scan();
  const s = lb.stats().get(ME);
  assert.ok(s, 'the old bet is on the board');
  assert.strictEqual(s.wagered, 10, 'Top Backers still shows every dollar wagered');
  assert.strictEqual(s.collected, 11.5);
  const { bets } = lb.betsOf(ME);
  assert.strictEqual(bets.length, 3);
  assert.strictEqual(bets.find((b) => b.id === '7').t, NOW - 1_000_000);
  assert.deepStrictEqual(lb.airdropUsdc(ME), { wagered: 5, collected: 9.5, fights: 1 }, 'only the settled two-sided fight counts');
  assert.deepStrictEqual(lb.airdropUsdc(YOU), { wagered: 5, collected: 0, fights: 1 }, 'the losing side of a real fight counts its wager');
  assert.ok(calls.getLogs < 400, `scan used ${calls.getLogs} getLogs calls`);
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'leaderboard-start.json'), 'utf8'));
  assert.strictEqual(saved.block, DEPLOYED);
});
