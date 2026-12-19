// node --test test/*.test.js  — tester rewards (testers.js): opted-in counts and referral bonuses.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'testers-'));
fs.writeFileSync(path.join(process.env.DATA_DIR, 'plays.json'), '{}');
const t = require('../testers');
const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), C = '0x' + 'c'.repeat(40);

test('anonymous counts file from PR 123 is removed', () => {
  assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR, 'plays.json')));
});

test('referrer is paid once, only after the new tester logs a fight', () => {
  const realNow = Date.now;
  Date.now = () => Date.parse('2026-12-04T11:00:00Z'); // join day must match the fight day below
  try { t.join(A); t.join(B, A); } finally { Date.now = realNow; }
  assert.equal(t.report().totals.referralsPaid, 0, 'nothing paid for an empty sign-up');
  assert.equal(t.publicStats(A).bonusPts, 0);
  assert.equal(t.publicStats(B).bonusPts, 2000, 'referred tester is credited on joining');
  const now = Date.parse('2026-12-04T12:00:00Z');
  t.logFight(B, 'loss', false, now);
  t.logFight(B, 'win', true, now);
  const r = t.report();
  assert.equal(r.totals.referralsPaid, 1);
  assert.equal(t.publicStats(A).bonusPts, 4000, 'referrer gets 4000 points');
  assert.equal(t.publicStats(B).bonusPts, 2000, 'referred tester gets 2000 points');
  t.logFight(B, 'win', false, now);
  assert.equal(t.publicStats(A).bonusPts, 4000, 'paid once');
  assert.equal(r.totals.referred, 1);
  assert.equal(r.totals.testers, 2);
  assert.equal(r.totals.playedAFight, 1);
  assert.equal(r.totals.fights, 2);
  assert.deepEqual(r.days.find((d) => d.day === '2026-12-04'), { day: '2026-12-04', newTesters: 2, activeTesters: 1, fights: 2 });
});

test('no self-referral, unknown referrer, or re-referral of an existing wallet', () => {
  t.join(C, C);
  t.join(C, A); // already joined: ignored
  t.join('0x' + 'd'.repeat(40), '0x' + 'e'.repeat(40)); // referrer never joined
  t.logFight(C, 'win', false);
  t.logFight('0x' + 'd'.repeat(40), 'win', false);
  assert.equal(t.report().totals.referralsPaid, 1);
  assert.equal(t.publicStats(C).bonusPts, 0, 'no bonus for self or late referral');
  assert.equal(t.publicStats('0x' + 'd'.repeat(40)).bonusPts, 0, 'no bonus for an unknown referrer');
});

test('solo points fights are practice: they log XP but add nothing to the airdrop score', () => {
  const E = '0x' + '1'.repeat(40);
  t.join(E);
  t.logFight(E, 'win', false, Date.now(), 100, 180);
  t.logFight(E, 'win', false, Date.now(), 1e9, 1e12); // a tampered client gains nothing
  const s = t.publicStats(E);
  assert.equal(s.fights, 2);
  assert.equal(s.airdrop.ptsWagered, 0);
  assert.equal(s.airdrop.score, 0);
});
