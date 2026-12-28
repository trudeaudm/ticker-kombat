// Sign-in sessions expire, and the per-IP limits can't be dodged with a made-up X-Forwarded-For.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Wallet } = require('ethers');

const DIR = process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'session-'));
const DAY = 86400000, OLD = '0x' + '9'.repeat(40);
fs.writeFileSync(path.join(DIR, 'testers.json'), JSON.stringify({ wallets: {}, sessions: { legacy: OLD } }));
const t = require('../testers');
const { clientIp } = require('../clientip');

const json = (res, code, body) => { res.code = code; res.body = body; };
async function call(op, body, headers = {}, ip = '10.0.0.1') {
  const req = { method: body ? 'POST' : 'GET', headers, socket: { remoteAddress: ip }, async *[Symbol.asyncIterator]() { yield JSON.stringify(body || {}); } };
  const res = {};
  await t.handle(req, res, new URL('/api/tester/' + op, 'http://x'), json);
  return res;
}
async function signIn(w) {
  const { nonce, message } = (await call('nonce')).body;
  return (await call('session', { nonce, addr: w.address, sig: await w.signMessage(message) })).body;
}
async function at(ms, fn) {
  const real = Date.now, base = real();
  Date.now = () => base + ms;
  try { return await fn(); } finally { Date.now = real; }
}

test('sign-ins made before expiry existed get one term, saved to disk', async () => {
  assert.equal(t.sessionAddr('legacy'), OLD);
  t.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(DIR, 'testers.json'), 'utf8'));
  assert.equal(saved.sessions.legacy, OLD);
  assert.ok(saved.sessionExp.legacy > Date.now() + 29 * DAY);
  await at(31 * DAY, async () => assert.equal(t.sessionAddr('legacy'), null));
});

test('a sign-in works for 30 days, then asks for a new signature and keeps the wallet', async () => {
  const w = Wallet.createRandom(), addr = w.address.toLowerCase(), { token } = await signIn(w);
  assert.equal(t.sessionAddr(token), addr);
  await at(29 * DAY, async () => assert.equal((await call('start', { token })).code, 200));
  await at(31 * DAY, async () => {
    assert.equal((await call('start', { token })).code, 401);
    const again = await signIn(w);
    assert.equal(t.sessionAddr(again.token), addr);
    assert.equal(again.bonusPts, 0);
  });
  assert.equal(t.sessionAddr(token), null, 'an expired token stays dead');
});

test('built-in object names are not session tokens', async () => {
  for (const token of ['constructor', '__proto__', 'toString']) assert.equal((await call('start', { token })).code, 401);
});

test('changing X-Forwarded-For does not reset the sign-in limit; other callers are unaffected', async () => {
  process.env.RENDER = 'true';
  try {
    const hit = (i, cf) => call('nonce', null, { 'x-forwarded-for': `1.2.3.${i}`, 'cf-connecting-ip': cf });
    let last;
    for (let i = 0; i < 61; i++) last = await hit(i, '203.0.113.7');
    assert.equal(last.code, 429);
    assert.equal((await hit(1, '203.0.113.8')).code, 200);
  } finally { delete process.env.RENDER; }
});

test('voice hands the real caller, not X-Forwarded-For, to its limit', async () => {
  Object.assign(process.env, { RENDER: 'true', ELEVENLABS_API_KEY: 'test', ELEVENLABS_VOICE_ID: 'v' });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(400) });
  try {
    const v = require('../voice');
    for (let i = 0; i < 120; i++) assert.equal(v._test.budget('203.0.113.9', 1), null);
    const res = { writeHead(c) { this.code = c; }, end() {} };
    const say = (cf) => v.handle({ headers: { 'x-forwarded-for': '9.9.9.9', 'cf-connecting-ip': cf }, socket: {} }, res, new URL('http://x/api/voice?s=Fight!&v=0'), json);
    await say('203.0.113.9');
    assert.equal(res.code, 429);
    await say('203.0.113.10');
    assert.equal(res.code, 200);
  } finally { globalThis.fetch = realFetch; for (const k of ['RENDER', 'ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID']) delete process.env[k]; }
});

test('clientIp: Cloudflare header only on Render, socket otherwise, IPv6 by /64', () => {
  const req = (cf, ip = '10.0.0.5') => ({ headers: { 'cf-connecting-ip': cf, 'x-forwarded-for': '6.6.6.6' }, socket: { remoteAddress: ip } });
  assert.equal(clientIp(req('203.0.113.1')), '10.0.0.5', 'off Render the header is only a claim');
  process.env.RENDER = 'true';
  try {
    assert.equal(clientIp(req('203.0.113.1')), '203.0.113.1');
    assert.equal(clientIp(req('junk')), '10.0.0.5');
    assert.equal(clientIp(req('2001:db8:1:2:aaaa::1')), clientIp(req('2001:db8:1:2:bbbb:0:0:9')));
    assert.notEqual(clientIp(req('2001:db8:1:2::1')), clientIp(req('2001:db8:1:3::1')));
    assert.equal(clientIp(req('::ffff:203.0.113.1')), '203.0.113.1');
  } finally { delete process.env.RENDER; }
});
