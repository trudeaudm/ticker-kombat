// node --test test/*.test.js  — gas sponsorship proxy (paymaster.js): failures are remembered per smart account.
const test = require('node:test');
const assert = require('node:assert');
const pm = require('../paymaster');

test('a sponsorship failure is reported for that account only, and in the public list', () => {
  const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40);
  assert.equal(pm.recentlyFailed(A), false);
  pm.noteFail(A, 'pm_getPaymasterStubData', 'request denied - contract not in allowlist', true);
  assert.equal(pm.recentlyFailed(A.toUpperCase().replace('0X', '0x')), true);
  assert.equal(pm.recentlyFailed(B), false);
  const s = pm.status(new URL('http://x/api/paymaster'));
  assert.equal(s.recent[0].upstream, true);
  assert.match(s.recent[0].error, /allowlist/);
  assert.ok(!JSON.stringify(s).includes(A), 'full addresses are not listed');
  assert.deepEqual(pm.status(new URL('http://x/api/paymaster?who=' + A)), { enabled: false, failed: true });
});
