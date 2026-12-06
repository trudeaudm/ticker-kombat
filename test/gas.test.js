// node --test test/*.test.js  — the keeper's ETH reserve (keeper/gas.js). No network.
const test = require('node:test');
const assert = require('node:assert');
const { ethers } = require('ethers');
const { gasGuard, reserveWei, _reset } = require('../keeper/gas');

test('extras pause under the reserve and resume above it', async () => {
  _reset();
  let bal = ethers.parseEther('0.001');
  const provider = { getBalance: async () => bal };
  const logs = [];
  const g = gasGuard(provider, '0x' + '1'.repeat(40), { reserve: ethers.parseEther('0.0005'), log: (m) => logs.push(m) });
  assert.strictEqual(await g.extrasOk(), true);
  bal = ethers.parseEther('0.0000017');
  g.spent();
  assert.strictEqual(await g.extrasOk(), false);
  assert.ok(/paused/.test(logs.at(-1)));
  assert.strictEqual(g.status().extrasPaused, true);
  bal = ethers.parseEther('0.01');
  g.spent();
  assert.strictEqual(await g.extrasOk(), true);
  assert.ok(/resume/.test(logs.at(-1)));
});

test('an unreadable balance never blocks', async () => {
  _reset();
  const g = gasGuard({ getBalance: async () => { throw new Error('rpc down'); } }, '0x' + '2'.repeat(40), { log: () => {} });
  assert.strictEqual(await g.extrasOk(), true);
});

test('KEEPER_ETH_RESERVE sets the reserve', () => {
  assert.strictEqual(reserveWei({ KEEPER_ETH_RESERVE: '0.002' }), ethers.parseEther('0.002'));
  assert.strictEqual(reserveWei({}), ethers.parseEther('0.0005'));
  assert.strictEqual(reserveWei({ KEEPER_ETH_RESERVE: 'x' }), ethers.parseEther('0.0005'));
});
