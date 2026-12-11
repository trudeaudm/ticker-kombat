// node --test test/*.test.js  — Base Builder Code (ERC-8021) suffix on every transaction the app sends.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { ethers } = require('ethers');
const B = require('../keeper/builder');
const pm = require('../paymaster');

// Reference value from ox/erc8021 Attribution.toDataSuffix({ codes: ['bc_td3eycyx'] }) (ox 0.x, Dec 2026),
// and Base's docs example for bc_b7k3p9da.
const SUFFIX = '62635f74643365796379780b0080218021802180218021802180218021';

test('the suffix matches ox/erc8021 and the Base docs example', () => {
  assert.equal(B.suffix({}), SUFFIX);
  assert.equal(B.suffixFor(['bc_b7k3p9da']), '62635f62376b33703964610b0080218021802180218021802180218021');
  assert.equal(B.suffixFor(['bc_td3eycyx', 'abc']), '62635f74643365796379782c6162630f0080218021802180218021802180218021');
  assert.ok(B.suffix({}).endsWith(B.MARKER));
});

test('BUILDER_CODE env overrides or turns it off', () => {
  assert.equal(B.suffix({ BUILDER_CODE: 'off' }), '');
  assert.equal(B.suffix({ BUILDER_CODE: '' }), SUFFIX);
  assert.equal(B.suffix({ BUILDER_CODE: 'bc_b7k3p9da' }), B.suffixFor(['bc_b7k3p9da']));
});

test('tag appends once and keeps the call decodable', () => {
  const I = new ethers.Interface(['function back(uint256 cardIdx, uint256 fightIdx, uint8 side, uint256 amount)', 'function approve(address,uint256)', 'function claimMany(uint256[] ids)']);
  for (const [fn, args] of [['back', [1, 2, 1, 5000000]], ['approve', ['0x' + '1'.repeat(40), 100000000n]], ['claimMany', [[1n, 2n, 3n]]]]) {
    const d = I.encodeFunctionData(fn, args);
    const t = B.tag(d, SUFFIX);
    assert.equal(t, d + SUFFIX);
    assert.equal(B.tag(t, SUFFIX), t, 'no double suffix');
    assert.deepEqual(I.decodeFunctionData(fn, t).toArray().map(String), I.decodeFunctionData(fn, d).toArray().map(String));
  }
  assert.equal(B.tag('0x1234', ''), '0x1234');
});

function fakeProvider(sent) {
  const net = new ethers.Network('base', 8453n);
  return {
    getNetwork: async () => net,
    getTransactionCount: async () => 7,
    estimateGas: async () => 50000n,
    getFeeData: async () => new ethers.FeeData(1n, 2n, 1n),
    resolveName: async (n) => n,
    broadcastTransaction: async (raw) => { sent.push(ethers.Transaction.from(raw)); return { hash: ethers.keccak256(raw) }; },
  };
}

test('keeper wallets sign the suffix into contract calls, once', async () => {
  const sent = [];
  const w = B.attribute(new ethers.Wallet(ethers.hexlify(ethers.randomBytes(32)), fakeProvider(sent)), { env: {}, log: () => {} });
  B.attribute(w, { env: {}, log: () => {} }); // idempotent
  const c = new ethers.Contract('0x' + '2'.repeat(40), ['function checkpoint(uint256[] ids)'], w);
  await c.checkpoint([1n, 2n], { gasLimit: 300000n });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].data.endsWith(SUFFIX));
  assert.equal(sent[0].data.split(B.MARKER).length, 2, 'suffix once');
  assert.equal(sent[0].gasLimit, 300000n);
});

test('keeper falls back to a plain transaction if the suffix step fails, broadcasting once', async () => {
  const sent = [];
  const logs = [];
  const w = B.attribute(new ethers.Wallet(ethers.hexlify(ethers.randomBytes(32)), fakeProvider(sent)), { env: {}, log: (m) => logs.push(m) });
  const pop = w.populateTransaction.bind(w);
  w.populateTransaction = async (tx) => { if (String(tx.data).endsWith(SUFFIX)) throw new Error('boom'); return pop(tx); };
  await w.sendTransaction({ to: '0x' + '3'.repeat(40), data: '0x12345678', gasLimit: 60000n });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data, '0x12345678');
  assert.match(logs[0], /without the builder code/);
});

test('BUILDER_CODE=off leaves keeper wallets untouched', () => {
  const w = new ethers.Wallet(ethers.hexlify(ethers.randomBytes(32)));
  const send = w.sendTransaction;
  B.attribute(w, { env: { BUILDER_CODE: 'off' } });
  assert.equal(w.sendTransaction, send);
});

test('the paymaster proxy still accepts sponsored batches with the suffix', () => {
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const A = new ethers.Interface(['function executeBatch((address target, uint256 value, bytes data)[] calls)']);
  const approve = '0x095ea7b3' + '0'.repeat(24) + '1'.repeat(40) + '0'.repeat(63) + '1';
  const cd = A.encodeFunctionData('executeBatch', [[[USDC, 0n, approve + SUFFIX]]]) + SUFFIX;
  assert.doesNotThrow(() => pm.check(cd));
});

// web/wallet.js in a sandbox: TKWallet.attributed adds the suffix and the optional dataSuffix capability,
// and never blocks a bet.
function loadWallet(config = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'wallet.js'), 'utf8');
  const store = {};
  const win = {
    addEventListener() {}, dispatchEvent() {}, console: { log() {} },
    fetch: async () => ({ ok: true, json: async () => config }),
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    location: { origin: 'https://www.tkombat.com' }, navigator: { userAgent: 'test' },
    document: { createElement: () => ({}), head: { appendChild() {} }, addEventListener() {}, querySelector: () => null },
    setTimeout, clearTimeout, Promise, Date, WeakSet, WeakMap, Map, Proxy, Event: class { constructor(t) { this.type = t; } },
  };
  win.window = win;
  vm.createContext(win);
  vm.runInContext(src, win);
  return win.TKWallet;
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('browser: eth_sendTransaction and wallet_sendCalls carry the builder code', async () => {
  const T = loadWallet({});
  await tick();
  const seen = [];
  const p = { request: async (a) => { seen.push(a); return '0xabc'; } };
  await T.attributed(p, { method: 'eth_sendTransaction', params: [{ from: '0x1', to: '0x2', data: '0xdfdf7ca7' }] });
  assert.equal(seen[0].params[0].data, '0xdfdf7ca7' + SUFFIX);
  await T.attributed(p, { method: 'wallet_sendCalls', params: [{ version: '1.0', calls: [{ to: '0x2', data: '0x095ea7b3', value: '0x0' }], capabilities: { paymasterService: { url: 'u' } } }] });
  const c = seen[1].params[0];
  assert.equal(c.calls[0].data, '0x095ea7b3' + SUFFIX);
  assert.deepEqual(JSON.parse(JSON.stringify(c.capabilities)), { paymasterService: { url: 'u' }, dataSuffix: { value: '0x' + SUFFIX, optional: true } });
  await T.attributed(p, { method: 'eth_call', params: [{ to: '0x2', data: '0x01' }] });
  assert.equal(seen[2].params[0].data, '0x01', 'reads are untouched');
});

test('browser: a wallet that refuses the suffix still gets the bet, without it from then on', async () => {
  const T = loadWallet({});
  await tick();
  const seen = [];
  const p = { request: async (a) => { seen.push(a); if (a.params[0].capabilities && a.params[0].capabilities.dataSuffix) { const e = new Error('unsupported capability'); e.code = 5700; throw e; } return { id: 'x' }; } };
  const args = { method: 'wallet_sendCalls', params: [{ version: '1.0', calls: [{ to: '0x2', data: '0x12' }] }] };
  assert.deepEqual(await T.attributed(p, args), { id: 'x' });
  assert.equal(seen.length, 2);
  assert.equal(seen[1], args, 'the original request, unchanged');
  await T.attributed(p, args);
  assert.equal(seen.length, 3, 'no suffix attempt the second time');
});

test('browser: a cancel is not retried', async () => {
  const T = loadWallet({});
  await tick();
  let n = 0;
  const p = { request: async () => { n++; const e = new Error('User rejected'); e.code = 4001; throw e; } };
  await assert.rejects(T.attributed(p, { method: 'eth_sendTransaction', params: [{ to: '0x2', data: '0x12' }] }), (e) => e.code === 4001);
  assert.equal(n, 1);
});

test('browser: server config can turn it off', async () => {
  const T = loadWallet({ builder: '' });
  await tick();
  const seen = [];
  const p = { request: async (a) => { seen.push(a); return '0x1'; } };
  const args = { method: 'eth_sendTransaction', params: [{ to: '0x2', data: '0x12' }] };
  await T.attributed(p, args);
  assert.equal(seen[0], args);
});
