// node --test test/knockdown.test.js — knockdown / TKO / one-hit KO rules (web/knockdown.js), no network.
const test = require('node:test');
const assert = require('node:assert');
const { scan, perSecond, tickAt } = require('../web/knockdown');

const KO = 1e9; // 0.10% = 10 ticks: knockdown 3.3 ticks (so 4), one-hit 7.5 (so 8), get up 0.5 (so 1)
const flat = (n, v = 0) => Array(n).fill(v);

test('a quiet round has no events', () => {
  const r = scan(flat(60), KO, null, true);
  assert.deepEqual(r.events, []);
  assert.equal(r.end, null);
});

test('no KO setting means no knockdowns', () => {
  const lead = flat(60); lead[10] = -20;
  assert.deepEqual(scan(lead, 0, null, true).events, []);
});

test('knockdown then gets up', () => {
  const lead = flat(60); for (let i = 10; i < 60; i++) lead[i] = -4; // A drops 4 ticks at 10s
  for (let i = 15; i < 60; i++) lead[i] = -3; // one tick back at 15s
  const r = scan(lead, KO, null, true);
  assert.deepEqual(r.events.map((e) => [e.s, e.kind, e.who]), [[10, 'down', 'a'], [15, 'up', 'a']]);
  assert.equal(r.end, null);
});

test('3 ticks is not a knockdown at a 10-tick KO (33% = 3.3)', () => {
  const lead = flat(60); for (let i = 10; i < 60; i++) lead[i] = -3;
  assert.deepEqual(scan(lead, KO, null, true).events, []);
});

test('stays down 10 seconds: TKO, the other side wins', () => {
  const lead = flat(60); for (let i = 20; i < 60; i++) lead[i] = 5; // B drops
  const r = scan(lead, KO, null, true);
  assert.deepEqual(r.events.map((e) => [e.s, e.kind, e.who]), [[20, 'down', 'b'], [30, 'tko', 'b']]);
  assert.deepEqual(r.end, { s: 30, kind: 'tko', winner: 'a' });
});

test('getting up on the tenth second counts', () => {
  const lead = flat(60); for (let i = 20; i < 60; i++) lead[i] = 5;
  for (let i = 30; i < 60; i++) lead[i] = 4;
  const r = scan(lead, KO, null, true);
  assert.deepEqual(r.events.map((e) => e.kind), ['down', 'up']);
});

test('saved by the bell when the minute ends during the count', () => {
  const lead = flat(60); for (let i = 55; i < 60; i++) lead[i] = -5;
  const r = scan(lead, KO, null, true);
  assert.deepEqual(r.events.map((e) => [e.s, e.kind]), [[55, 'down'], [60, 'bell']]);
  assert.equal(r.end, null);
  // still counting while the minute is open
  const open = scan(lead.slice(0, 58), KO, null, false);
  assert.equal(open.down.who, 'a');
});

test('one-hit KO over two seconds (two blocks)', () => {
  const lead = flat(60); for (let i = 30; i < 60; i++) lead[i] = 3; for (let i = 31; i < 60; i++) lead[i] = 8; // B: 3 then 8 within 2s
  const r = scan(lead, KO, null, true);
  assert.deepEqual(r.end, { s: 31, kind: 'out', winner: 'a' });
});

test('a two-second slide of 4 + 4 is a knockdown, not a one-hit', () => {
  const lead = flat(60); for (let i = 30; i < 60; i++) lead[i] = -3; for (let i = 32; i < 60; i++) lead[i] = -6;
  // 3 at 30s (no), 3 more at 32s: neither second is 33% on its own, and 6 over 2s is under 75%
  assert.deepEqual(scan(lead, KO, null, true).events, []);
});

test('one-hit KO while already down', () => {
  const lead = flat(60); for (let i = 10; i < 60; i++) lead[i] = -4; for (let i = 13; i < 60; i++) lead[i] = -12;
  const r = scan(lead, KO, null, true);
  assert.deepEqual(r.events.map((e) => e.kind), ['down', 'out']);
  assert.equal(r.end.winner, 'b');
});

test('custom rules (dry-run tuning)', () => {
  const lead = flat(60); for (let i = 10; i < 60; i++) lead[i] = -3;
  assert.deepEqual(scan(lead, KO, { kd: 2500 }, true).events.map((e) => e.kind), ['down', 'tko']);
});

test('perSecond and tickAt read the oracle the same way', () => {
  assert.deepEqual(perSecond([0n, 5n, 10n, 12n]), [5, 5, 2]);
  const L = [[100, 1], [102, 3], [106, -2]];
  assert.deepEqual([99, 100, 101, 102, 105, 106, 200].map((t) => tickAt(L, t)), [1, 1, 1, 3, 3, -2, -2]);
});
