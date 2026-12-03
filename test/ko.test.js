// node --test test/*.test.js  — KO per fight type: KO_BPS / KO_BPS_MAIN / KO_BPS_PAIRS, KO_BPS_WILDCARD (no network).
const test = require('node:test');
const assert = require('node:assert');
const { koConfig, koFor } = require('../keeper/rotate');

test('default is 0.10% on main cards and nothing on wildcards', () => {
  const c = koConfig({});
  assert.equal(koFor(c, 'META', 'GOOGL', 3), 10n ** 9n); // 10 bp in 1e12 units, same as before
  assert.equal(koFor(c, 'META', 'GOOGL', 1), 0n);
});

test('KO_BPS_WILDCARD sets wildcards on their own, independent of main cards', () => {
  const c = koConfig({ KO_BPS_MAIN: '20', KO_BPS_WILDCARD: '35' });
  assert.equal(koFor(c, 'BE', 'SKHY', 1), 35n * 10n ** 8n);
  assert.equal(koFor(c, 'META', 'GOOGL', 3), 20n * 10n ** 8n);
  assert.equal(koFor(koConfig({ KO_BPS: '20' }), 'BE', 'SKHY', 1), 0n); // KO_BPS alone never reaches wildcards
  assert.equal(koFor(koConfig({ KO_BPS_WILDCARD: '0' }), 'BE', 'SKHY', 1), 0n);
  assert.equal(koFor(koConfig({ KO_BPS_WILDCARD: '35', KO_BPS_PAIRS: 'BE/SKHY:50' }), 'SKHY', 'BE', 1), 50n * 10n ** 8n);
});

test('KO_BPS_MAIN beats KO_BPS, pair overrides beat both, either order', () => {
  const c = koConfig({ KO_BPS: '12', KO_BPS_MAIN: '20', KO_BPS_PAIRS: 'googl/meta:15, NVDA/SNDK:7.5, junk, X/Y:abc' });
  assert.equal(koFor(c, 'AAPL', 'SPCX', 3), 20n * 10n ** 8n);
  assert.equal(koFor(c, 'META', 'GOOGL', 3), 15n * 10n ** 8n);
  assert.equal(koFor(c, 'SNDK', 'NVDA', 3), 75n * 10n ** 7n);
  assert.equal(koFor(c, 'X', 'Y', 3), 20n * 10n ** 8n);
  assert.equal(koFor(c, 'META', 'GOOGL', 1), 0n);
  assert.equal(koFor(koConfig({ KO_BPS: '12' }), 'A', 'B', 3), 12n * 10n ** 8n);
  assert.equal(koFor(koConfig({ KO_BPS: '0' }), 'A', 'B', 3), 10n ** 9n); // 0 / junk falls back to the default
});
