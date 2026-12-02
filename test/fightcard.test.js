// node --test test/fightcard.test.js
const test = require('node:test');
const assert = require('node:assert');
const { png, gif, fightSpec, vsSpec } = require('../fightcard');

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
