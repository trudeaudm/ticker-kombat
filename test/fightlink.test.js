// node --test test/fightlink.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parse, describe, render } = require('../fightlink');

const LIVE = '0xbafdca1211f86f955b56ceaa56093136c82e9d3f';
const OLD = '0x90e3f99a9151aee3f72a23651890991b74dbc8b2';

test('parse: card, card/fight, tag/card/fight', () => {
  assert.deepStrictEqual(parse('/fight/2'), { rounds: LIVE, card: 2, idx: null });
  assert.deepStrictEqual(parse('/fight/2/17/'), { rounds: LIVE, card: 2, idx: 17 });
  assert.deepStrictEqual(parse('/fight/90e3f9/1/5'), { rounds: OLD, card: 1, idx: 5 });
  assert.deepStrictEqual(parse('/fight/0xbafdca/0/0'), { rounds: LIVE, card: 0, idx: 0 });
  for (const bad of ['/fight', '/fight/', '/fight/x', '/fight/1/y', '/fight/zzzzzz/1/2', '/fight/abcdef/1/2', '/fight/1/2/3/4'])
    assert.strictEqual(parse(bad), null, bad);
});

const base = { rounds: LIVE, card: 2, idx: 17, A: 'NVDA', B: 'SNDK', live: true, bo: 3, amtA: 3, amtB: 2, round: 0, winsA: 0, winsB: 0, result: 0, ko: false, bell: 0 };

test('describe: open, settled, refunded', () => {
  assert.match(describe(base).title, /NVDA vs SNDK: who you got\?/);
  assert.match(describe(base).desc, /\$5\.00 wagered \(NVDA \$3\.00 \/ SNDK \$2\.00\)/);
  const now = Date.now() / 1000;
  assert.match(describe({ ...base, bell: now - 130, round: 1 }).desc, /Round 2 is live/);
  assert.match(describe({ ...base, bell: now - 70 }).desc, /Break before round 2/);
  assert.strictEqual(describe({ ...base, result: 2, winsA: 1, winsB: 2 }).title, 'SNDK beats NVDA 2-1');
  assert.strictEqual(describe({ ...base, result: 1, ko: true, winsA: 1 }).title, 'NVDA beats SNDK by KO');
  assert.match(describe({ ...base, result: 3 }).title, /no contest/);
});

test('render: preview tags, Farcaster button and boot data', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
  const out = render(html, { rounds: LIVE, card: 2, idx: null }, { ...base, A: 'A"<b>' });
  assert.match(out, /<title>A&quot;&lt;b&gt; vs SNDK: who you got\? · Ticker Kombat<\/title>/);
  assert.match(out, /<meta property="og:url" content="https:\/\/www\.tkombat\.com\/fight\/bafdca\/2\/17">/);
  assert.match(out, /<meta name="twitter:title" content="A&quot;&lt;b&gt; vs SNDK: who you got\?">/);
  const fc = /<meta name="fc:miniapp" content='([^']*)'>/.exec(out);
  const j = JSON.parse(fc[1]);
  assert.strictEqual(j.button.action.url, 'https://www.tkombat.com/fight/bafdca/2/17');
  assert.strictEqual(j.button.title, 'Watch the fight');
  assert.match(out, /<meta property="og:image" content="https:\/\/www\.tkombat\.com\/og\/fight\/bafdca\/2\/17\.png\?v=[\w-]+">/);
  assert.match(out, /<meta name="twitter:image" content="https:\/\/www\.tkombat\.com\/og\/fight\/bafdca\/2\/17\.png/);
  assert.match(j.imageUrl, /^https:\/\/www\.tkombat\.com\/og\/fight\/bafdca\/2\/17\.gif\?v=/);
  assert.match(out, /window\.TKFIGHT=\{"c":"0xbafdca[0-9a-f]+","card":2,"idx":17\}/);
  // no chain answer: still a working page for the card's current fight
  const plain = render(html, { rounds: LIVE, card: 2, idx: null }, null);
  assert.match(plain, /og:url" content="https:\/\/www\.tkombat\.com\/fight\/2"/);
  assert.match(plain, /"idx":null/);
  assert.match(plain, /og:image" content="https:\/\/www\.tkombat\.com\/icons\/og-image\.png"/);
});
