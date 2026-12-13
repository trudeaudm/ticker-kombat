// node --test test/  — server points ledger (points.js): bets on real card fights, settled from the contract's result.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'points-'));
process.env.AIRDROP_MAX_PTS = '1500';
delete process.env.ROUNDS;
const t = require('../testers');
const P = require('../points');
const ROUNDS = require('../contracts').contracts().rounds.live;

const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), R = '0x' + 'e'.repeat(40), X = '0x' + 'f'.repeat(40);
const w = (n) => BigInt(n).toString(16).padStart(64, '0');
const chain = { open: true, id: 77n, bell: 1000, result: 0 };
P._setCall(async (to, data) => {
  assert.strictEqual(to, ROUNDS);
  if (data.startsWith('0x42d21ef7')) return '0x' + w(chain.id) + w(chain.bell) + w(chain.open ? 1 : 0) + w(10000) + w(10000);
  if (data.startsWith('0x71bfabca')) return '0x' + w(chain.result);
  throw new Error('unexpected call');
});

test('a wallet must join before it can bet; it starts with 1,000 points plus any referral bonus', async () => {
  await assert.rejects(P.bet(A, 0, 0, 100), /join/);
  t.join(R); t.join(A); t.join(B, R); // B was referred by R: +2,000
  assert.strictEqual(P.view(A).bal, 1000);
  assert.strictEqual(P.view(B).bal, 3000);
  assert.strictEqual(P.view(X).joined, false);
});

test('bets are checked against the contract window, the stake limits, one side and the balance', async () => {
  await assert.rejects(P.bet(A, 0, 0, 5), /stake/);
  await assert.rejects(P.bet(A, 0, 2, 100), /bad fight/);
  chain.open = false;
  await assert.rejects(P.bet(A, 0, 0, 100), /closed/);
  chain.open = true;
  const r = await P.bet(A, 0, 0, 300);
  assert.strictEqual(r.bal, 700);
  await P.bet(A, 0, 0, 200);
  await assert.rejects(P.bet(A, 0, 0, 10), /at most 500/);
  await assert.rejects(P.bet(A, 0, 1, 10), /other side/);
  await P.bet(B, 0, 1, 400);
  assert.strictEqual(P.view(A).open[0].pays, 700);
});

test('the contract result settles it: a win returns the stake plus 40%, a loss nothing', async () => {
  await P.settle(chain.bell + 120); // still running
  assert.strictEqual(P.view(A).bal, 500);
  chain.result = 1; // A won
  const heard = [];
  P.onSettled((e) => heard.push(e));
  P.onSettled(() => { throw new Error('a broken listener'); });
  await P.settle(chain.bell + 400);
  assert.deepStrictEqual(heard.map((e) => [e.addr, e.paid]).sort(), [[A, 700], [B, 0]]);
  assert.strictEqual(t.publicStats(A).pts, 1200);
  assert.strictEqual(t.publicStats(X).pts, null);
  assert.strictEqual(P.view(A).bal, 500 + 700);
  assert.strictEqual(P.view(B).bal, 3000 - 400);
  assert.deepStrictEqual(P.volume(A), { wagered: 500, won: 700 });
  assert.deepStrictEqual(P.volume(B), { wagered: 400, won: 0 });
  await P.settle(chain.bell + 900); // never paid twice
  assert.strictEqual(P.view(A).bal, 1200);
});

test('a refunded fight returns the stake and adds no volume', async () => {
  Object.assign(chain, { id: 78n, bell: 2000, result: 0 });
  await P.bet(B, 1, 0, 250);
  chain.result = 3;
  await P.settle(chain.bell + 400);
  assert.strictEqual(P.view(B).bal, 2600);
  assert.deepStrictEqual(P.volume(B), { wagered: 400, won: 0 });
});

test('the airdrop score uses the server ledger, capped at AIRDROP_MAX_PTS', async () => {
  const a = t.publicStats(A).airdrop;
  assert.strictEqual(a.ptsWagered, 500);
  assert.strictEqual(a.ptsWon, 700);
  assert.strictEqual(a.score, 1200);
  Object.assign(chain, { id: 79n, bell: 3000, result: 0 });
  await P.bet(A, 2, 1, 500);
  chain.result = 2;
  await P.settle(chain.bell + 400);
  const b = t.publicStats(A).airdrop;
  assert.strictEqual(b.ptsWagered + b.ptsWon, 1000 + 1400);
  assert.strictEqual(b.score, 1500, 'capped');
});
