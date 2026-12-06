// node --test test/*.test.js  — deploy window (deploy.js) and keeper graceful shutdown (keeper/shutdown.js).
const test = require('node:test');
const assert = require('node:assert');
const { judge, fightEnd } = require('../deploy');
const SD = require('../keeper/shutdown');

const T = 1_800_000_000; // a bell, unix seconds
const bo3 = (o) => ({ card: 0, A: 'META', B: 'GOOGL', bo: 3, bell: T, staked: true, result: 0, ...o });
const cfg = { pre: 90, late: 300, clear: 240 };

test('fight end: last scoring minute of bo3 and bo1', () => {
  assert.strictEqual(fightEnd(T, 3), T + 300); // R1 T..T+60, R2 T+120..T+180, R3 T+240..T+300
  assert.strictEqual(fightEnd(T, 1), T + 60);
});

test('no live staked fight: ok', () => {
  assert.ok(judge([], T, cfg).ok);
  assert.ok(judge([bo3({ staked: false })], T + 100, cfg).ok, 'unstaked fights never hold a deploy');
  assert.ok(judge([bo3({ result: 1 })], T + 100, cfg).ok, 'a settled fight is done');
});

test('a staked fight holds the deploy from before its bell through its last round', () => {
  for (const t of [T - 90 - 240, T - 60, T, T + 150, T + 300, T + 600]) assert.ok(!judge([bo3()], t, cfg).ok, 'busy at ' + (t - T));
  const j = judge([bo3()], T + 100, cfg);
  assert.strictEqual(j.busy.length, 1);
  assert.strictEqual(j.clearAt, T + 330);
  assert.ok(j.retryInS >= 15 && j.retryInS <= 120);
});

test('far-off bell or a fight the keeper never settled stop holding', () => {
  assert.ok(judge([bo3()], T - 90 - 241, cfg).ok, 'bell further away than the lookahead');
  assert.ok(judge([bo3()], T + 300 + 301, cfg).ok, 'unsettled long after its end (keeper down): deploy anyway');
});

test('one busy card among idle ones is enough to wait', () => {
  const j = judge([bo3({ staked: false }), bo3({ card: 2, bo: 1, bell: T + 30 })], T, cfg);
  assert.ok(!j.ok);
  assert.deepStrictEqual(j.busy.map((b) => b.card), [2]);
});

test('shutdown: stop flag and waiting for running passes', async () => {
  assert.strictEqual(SD.stopping, false);
  SD.hold(1);
  setTimeout(() => SD.hold(-1), 300);
  SD.stop();
  assert.strictEqual(SD.stopping, true);
  assert.strictEqual(await SD.idle(3000), true);
  SD.hold(1);
  assert.strictEqual(await SD.idle(300), false, 'gives up after the timeout');
  SD.hold(-1);
});
