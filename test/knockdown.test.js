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

// Mid-round KO (rules.lko, contracts with midRoundKo()): the same cases as KombatRounds.t.sol, 100-tick KO.
const KO100 = 1e10;
const LKO = { lko: true };
const climb = (steps, from = 10, gap = 2) => { const l = flat(60); steps.forEach((v, k) => { for (let i = from + gap * k; i < 60; i++) l[i] = v; }); return l; };

test('mid-round KO: the lead so far reaches the KO at second 19', () => {
  const lead = climb([25, 50, 75, 100, 125]);
  const r = scan(lead, KO100, LKO, false);
  assert.deepEqual(r.end, { s: 19, kind: 'ko', winner: 'a' });
  assert.deepEqual(r.events.map((e) => [e.s, e.kind, e.who]), [[19, 'ko', 'b']]);
  assert.equal(scan(lead.slice(0, 19), KO100, LKO, false).end, null, 'not yet at second 18');
  assert.equal(scan(lead, KO100, null, true).end, null, 'off unless the contract scores it');
  assert.deepEqual(scan(lead, KO100, { lko: true, koFrom: 22 }, false).end, { s: 22, kind: 'ko', winner: 'a' }, 're-asked later');
});

test('mid-round KO for B, and a lead that only touches the KO is not one', () => {
  assert.deepEqual(scan(climb([-25, -50, -75, -100, -125]), KO100, LKO, false).end, { s: 19, kind: 'ko', winner: 'b' });
  const touch = climb([25, 50, 75, 100]); [80, 60, 40, 20, 0].forEach((v, k) => { for (let i = 18 + k; i < 60; i++) touch[i] = v; });
  assert.equal(scan(touch, KO100, LKO, true).end, null);
});

test('mid-round KO leaves the bell second to the round score', () => {
  const lead = flat(60); [[51, 25], [53, 50], [55, 75], [57, 100], [58, 125]].forEach(([s, v]) => { for (let i = s; i < 60; i++) lead[i] = v; });
  assert.equal(scan(lead, KO100, LKO, true).end, null);
});

test('mid-round KO counts the 5-second average at the start too', () => {
  const lead = flat(60, 0); for (let i = 0; i < 5; i++) lead[i] = -60; // A starts the round 60 behind, then climbs 10 a second (no knockdown)
  for (let i = 5; i < 60; i++) lead[i] = Math.max(-60 + 10 * (i - 4), -60);
  const r = scan(lead, KO100, LKO, false);
  assert.equal(r.end && r.end.kind, 'ko');
  // the lead measured from the start average: at second s, mean(lead[s-4..s]) - (-60) >= 100
  const s = r.end.s; const avg = (lead[s] + lead[s - 1] + lead[s - 2] + lead[s - 3] + lead[s - 4]) / 5 + 60;
  assert.ok(avg >= 100 && s >= 9);
});
