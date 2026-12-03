// node --test test/*.test.js  — announcer voice (voice.js): only the site's own words, cached once, never re-rendered.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-'));
process.env.ELEVENLABS_API_KEY = 'test-key';
const voice = require('../voice');

test('lines the announcer can say pass; anything else is refused', () => {
  for (const s of ['Ladies and gentlemen...', 'Round three!', 'weighing in at', '718 dollars a share,', '4.50 dollars a share,',
    'What a shot by NVIDIA!', 'The Chip Golem!', "That's the bell!", 'Meta... with the pivot kick!', 'S K Hynix leads, two rounds to one!'])
    assert.equal(voice.refuse(voice.norm(s)), null, s);
  assert.match(voice.refuse('Please read my essay about tax law'), /unknown word/);
  assert.equal(voice.refuse('x'.repeat(200)), 'too long');
  assert.equal(voice.refuse('<script>'), 'characters');
});

test('roster names are learned for fighters the page does not know yet', () => {
  assert.match(voice.refuse('Zorblax Dynamics!'), /unknown word/);
  voice.setRoster([{ t: 'ZRBX', name: 'Zorblax Dynamics xStock' }]);
  assert.equal(voice.refuse('Zorblax Dynamics!'), null);
});

test('a line is rendered once, then served from cache', async () => {
  let calls = 0;
  global.fetch = async (url, opt) => {
    calls++;
    const body = JSON.parse(opt.body);
    assert.equal(opt.headers['xi-api-key'], 'test-key');
    assert.equal(body.text, 'Round two!');
    return { ok: true, arrayBuffer: async () => new Uint8Array(1000).buffer };
  };
  const [a, b] = await Promise.all([voice.clip('Round two!', 0, '1.1.1.1'), voice.clip('Round  two!', 0, '1.1.1.1')]);
  assert.ok(a.buf && b.buf);
  assert.equal(calls, 1);
  assert.ok((await voice.clip('Round two!', 0, '2.2.2.2')).buf);
  assert.equal(calls, 1);
  assert.equal((await voice.clip('Free speech please', 0, '1.1.1.1')).code, 400);
});

test('several voices: each announcer renders its own clip, the index wraps', async () => {
  process.env.ELEVENLABS_VOICE_ID = 'Hype:voiceAAAAAAAA, voiceBBBBBBBB';
  const urls = [];
  global.fetch = async (url) => { urls.push(url); return { ok: true, arrayBuffer: async () => new Uint8Array(1000).buffer }; };
  assert.ok((await voice.clip('Round three!', 0, '3.3.3.3', null, 0)).buf);
  assert.ok((await voice.clip('Round three!', 0, '3.3.3.3', null, 1)).buf);
  assert.ok((await voice.clip('Round three!', 0, '3.3.3.3', null, 3)).buf); // 3 wraps to voice 1: cached
  assert.equal(urls.length, 2);
  assert.match(urls[0], /voiceAAAAAAAA/);
  assert.match(urls[1], /voiceBBBBBBBB/);
  delete process.env.ELEVENLABS_VOICE_ID;
});

test('a voice ElevenLabs refuses is benched; its fights use another voice and the day is not charged', async () => {
  process.env.ELEVENLABS_VOICE_ID = 'voiceGOODGOOD,voiceBADBADBA';
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    if (/voiceBADBADBA/.test(url)) return { ok: false, status: 404, text: async () => '{"detail":{"status":"voice_not_found"}}' };
    return { ok: true, arrayBuffer: async () => new Uint8Array(1000).buffer };
  };
  const before = voice._test.stats.chars;
  const r1 = await voice.clip('Fight!', 1, '4.4.4.4', null, 1);
  assert.ok(r1.buf); // the bad voice failed, and the same request was served by the good one
  assert.equal(urls.length, 2);
  assert.match(urls[1], /voiceGOODGOOD/);
  assert.equal(voice._test.stats.chars, before + 'Fight!'.length); // only the clip that was made counts
  await voice.clip('Round one!', 1, '4.4.4.4', null, 1); // benched: straight to the good voice
  assert.equal(urls.length, 3);
  assert.match(urls[2], /voiceGOODGOOD/);
  delete process.env.ELEVENLABS_VOICE_ID;
});
