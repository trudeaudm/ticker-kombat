// node --test test/  — the USDC scan when the RPC is busy or out of credits: it keeps its block range (halving it once
// meant ~5,000 requests a minute for the rest of the scan) and carries on from where it stopped. No network.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-'));
for (const k of ['ROUNDS', 'MARATHON', 'ARENA', 'ROUNDS_DRAIN']) delete process.env[k];
const LATEST = 40_000_000, DEPLOYED = LATEST - 6_000_000;
const hex = (n) => '0x' + BigInt(n).toString(16);

let refuse = null, limit = 50_000, logs = 0, from = [];
global.fetch = async (url, opts) => {
  const { id, method, params } = JSON.parse(opts.body);
  const out = (x, status = 200) => ({ status, text: async () => '', json: async () => ({ jsonrpc: '2.0', id, ...x }) });
  if (method === 'eth_getBlockByNumber') return out({ result: { number: hex(LATEST), timestamp: hex(1_800_000_000) } });
  if (method === 'eth_getCode') return out({ result: parseInt(params[1], 16) >= DEPLOYED ? '0x60' : '0x' });
  logs++;
  const a = parseInt(params[0].fromBlock, 16), b = parseInt(params[0].toBlock, 16);
  if (refuse) return refuse(out);
  if (b - a + 1 > limit) return out({ error: { message: 'block range too large' } });
  from.push([a, b]);
  return out({ result: [] });
};

test('a busy or out-of-credits RPC never shrinks the scan range', async () => {
  const lb = require('../leaderboard');
  for (const r of [
    (out) => out({ error: { message: 'Monthly capacity limit exceeded. Visit https://dashboard.alchemy.com/settings/billing to upgrade' } }),
    (out) => out({ error: { message: 'Your app has exceeded its compute units per second capacity' } }),
    (out) => out({}, 429),
    () => { throw new TypeError('fetch failed'); },
  ]) {
    refuse = r; logs = 0;
    await lb.scan();
    assert.strictEqual(logs, 1, 'stops at the first refusal');
  }
  assert.match(lb.board().error, /fetch failed/);
  refuse = null; logs = 0;
  await lb.scan();
  assert.ok(lb.board().updated > 0, 'finished');
  assert.ok(logs < 260, `6M blocks took ${logs} calls`);
  assert.strictEqual(from[0][0], DEPLOYED);
  for (let i = 1; i < from.length; i++) assert.strictEqual(from[i][0], from[i - 1][1] + 1, 'no block skipped');
});
