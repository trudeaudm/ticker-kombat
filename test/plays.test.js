// node --test test/*.test.js  — anonymous play counts (plays.js): counts only, unique per browser per day.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plays-'));
const plays = require('../plays');

test('counts unique visitors and players per day, ignores junk', () => {
  const d1 = Date.parse('2026-12-03T12:00:00Z'), d2 = Date.parse('2026-12-04T12:00:00Z');
  assert.ok(plays.record('visit', 'aaaaaaaa1', d1));
  assert.ok(plays.record('visit', 'aaaaaaaa1', d1));
  assert.ok(plays.record('start', 'aaaaaaaa1', d1));
  assert.ok(plays.record('end', 'aaaaaaaa1', d1));
  assert.ok(plays.record('visit', 'bbbbbbbb2', d1));
  assert.ok(plays.record('start', 'aaaaaaaa1', d2));
  assert.ok(plays.record('start', 'cccccccc3', d2));
  assert.equal(plays.record('hack', 'aaaaaaaa1', d1), false);
  assert.equal(plays.record('visit', 'x', d1), false);
  assert.equal(plays.record('visit', '<script>alert(1)</script>', d1), false);
  const r = plays.report();
  assert.deepEqual(r.totals.visitors, 3);
  assert.deepEqual(r.totals.players, 2);
  assert.equal(r.totals.fightsStarted, 3);
  assert.equal(r.totals.fightsFinished, 1);
  assert.deepEqual(r.days.map((d) => [d.day, d.visitors, d.players, d.visits]), [['2026-12-04', 2, 2, 0], ['2026-12-03', 2, 1, 3]]);
  assert.ok(!JSON.stringify(r).includes('aaaaaaaa1'));
  plays.flush();
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'plays.json')));
});
