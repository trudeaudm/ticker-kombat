// node --test test/fightcard.test.js
const test = require('node:test');
const assert = require('node:assert');
const { png, gif, draw, cachedImage, fightSpec, vsSpec } = require('../fightcard');

const v = { idx: 17, A: 'NVDA', B: 'SNDK', bo: 3, amtA: 3, amtB: 2, round: 1, winsA: 1, winsB: 0, result: 0, ko: false, bell: 0 };

test('fightSpec: live, settled, refunded', () => {
  assert.deepStrictEqual([fightSpec(v).kind, fightSpec(v).bottom], ['fight', 'WHO YOU GOT? · $5.00 POT']);
  const won = fightSpec({ ...v, result: 2, winsA: 1, winsB: 2 });
  assert.deepStrictEqual([won.kind, won.winner, won.bottom], ['win', 1, 'SNDK WINS 2-1']);
  assert.strictEqual(fightSpec({ ...v, result: 1, ko: true }).bottom, 'NVDA WINS BY KO');
  assert.strictEqual(fightSpec({ ...v, result: 3 }).kind, 'void');
  assert.strictEqual(vsSpec('NVDA', 'TSLA', new URLSearchParams('w=b&ko=1')).bottom, "TSLA KO'D NVDA");
});

test('png and gif: real images with the fighters (and a stand-in for an unknown stock)', async () => {
  const p = await png(fightSpec(v));
  assert.strictEqual(p.subarray(1, 4).toString(), 'PNG');
  assert.strictEqual(p.readUInt32BE(16), 1200); assert.strictEqual(p.readUInt32BE(20), 630);
  const g = await gif(fightSpec({ ...v, A: 'ZZZZ', result: 1 }));
  assert.strictEqual(g.subarray(0, 6).toString(), 'GIF89a');
  assert.strictEqual(g.readUInt16LE(6), 600); assert.strictEqual(g.readUInt16LE(8), 400);
});

test('draw: each image comes from its own process, so the fighters never stay in the server\'s memory', async () => {
  const before = process.memoryUsage().rss;
  for (const [a, b] of [['NVDA', 'TSLA'], ['META', 'GOOGL'], ['AAPL', 'AMZN'], ['MSFT', 'MSTR'], ['AMD', 'COIN'], ['SNDK', 'SPCX']]) {
    const p = await draw('png', vsSpec(a, b, new URLSearchParams('w=a')));
    assert.strictEqual(p.subarray(1, 4).toString(), 'PNG');
  }
  assert.strictEqual((await draw('gif', fightSpec(v))).subarray(0, 6).toString(), 'GIF89a');
  const grew = (process.memoryUsage().rss - before) / 1048576;
  assert.ok(grew < 60, `server grew ${grew.toFixed(0)} MB`); // drawing these six in-process keeps ~200 MB
  await assert.rejects(draw('png', null), /drawing failed/);
});

test('cachedImage: one at a time, one drawing per image, and a failure does not block the next', async () => {
  let now = 0, most = 0, made = 0;
  const make = async () => { made++; most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 10)); now--; return Buffer.from('x'); };
  const bad = cachedImage('bad', 1000, async () => { throw new Error('no'); });
  const all = Promise.all(['a', 'a', 'b', 'c', 'a'].map((k) => cachedImage(k, 60000, make)));
  await assert.rejects(bad, /no/);
  await all;
  await cachedImage('a', 60000, make);
  assert.deepStrictEqual([made, most], [3, 1]);
  const many = [...Array(25)].map((_, i) => cachedImage('m' + i, 60000, make));
  const res = await Promise.allSettled(many);
  assert.strictEqual(res.filter((r) => r.status === 'rejected').length, 5, 'past 20 waiting, the site image is used');
});
