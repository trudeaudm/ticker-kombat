// Shareable fight links: /fight/<tag>/<card>/<fight>, /fight/<card>/<fight> and /fight/<card>.
//
// <tag> is the start of the KombatRounds contract address (6 hex characters, e.g. 010dbe), so a link keeps pointing
// at the same fight after a redeploy, when card and fight numbers start again from 0 on the new contract. Without a
// tag the link means the live contract; without a fight number it means the card's current fight.
//
// The page is web/index.html with its title and link-preview tags (Open Graph, X, Farcaster) rewritten for that
// fight: the matchup, the money on it and, once it is settled, the result. A small script tag tells the page which
// fight to open. Crawlers (X, Discord, Telegram, Farcaster) don't run scripts, so the server has to fill these in.
const fs = require('fs');
const path = require('path');
const { contracts } = require('./contracts');

const SITE = (process.env.SITE_URL || 'https://www.tkombat.com').replace(/\/+$/, '');
const INDEX = path.join(__dirname, 'web', 'index.html');
const ABI = [
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function current(uint256) view returns (uint256 cur, uint256 bell)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function finishKind(uint256) view returns (uint8)',
];

const tagOf = (addr) => String(addr).toLowerCase().slice(2, 8);
const pathOf = (addr, card, idx) => `/fight/${tagOf(addr)}/${card}/${idx}`;

/** The fight a /fight/... path names: { rounds, card, idx } (idx null = the card's current fight), or null. */
function parse(pathname) {
  const m = /^\/fight\/(.*?)\/?$/.exec(pathname);
  if (!m) return null;
  const seg = m[1].split('/').filter(Boolean);
  const num = (x) => (/^\d{1,9}$/.test(x) ? Number(x) : null);
  const c = contracts();
  let rounds = c.rounds.live, card, idx = null;
  if (seg.length === 1) card = num(seg[0]);
  else if (seg.length === 2) { card = num(seg[0]); idx = num(seg[1]); if (idx === null) return null; }
  else if (seg.length === 3) {
    const t = seg[0].toLowerCase().replace(/^0x/, '');
    if (!/^[0-9a-f]{4,40}$/.test(t)) return null;
    const hits = c.rounds.all.filter((a) => a.slice(2).startsWith(t));
    if (hits.length !== 1) return null;
    rounds = hits[0]; card = num(seg[1]); idx = num(seg[2]);
    if (idx === null) return null;
  } else return null;
  if (card === null) return null;
  return { rounds, card, idx };
}

/** How a stopped fight ended, in words: the ko flag alone is true for a KO, a TKO and a one-hit KO. */
const byKo = (kind) => (kind === 'tko' ? ' by TKO' : kind === 'out' ? ' by KO (one hit)' : ' by KO');
const usd = (n) => '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(2));

/** What the link preview says about a fight, read from the contract (cached briefly). */
const infoCache = new Map();
async function info(provider, { rounds, card, idx }) {
  const key = `${rounds}:${card}:${idx}`;
  const hit = infoCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.v;
  const { ethers } = require('ethers');
  const c = new ethers.Contract(rounds, ABI, provider);
  const b8 = (h) => ethers.toUtf8String(ethers.getBytes(h)).replace(/\0+$/, '');
  const k = await c.getCard(card);
  if (idx === null) idx = Number((await c.current(card)).cur);
  const f = await c.getFight((BigInt(card) << 64n) | BigInt(idx));
  const v = { rounds, card, idx, A: b8(k.tickA) || 'A', B: b8(k.tickB) || 'B', live: k.live, bo: Number(k.bo),
    amtA: Number(f.amtA) / 1e6, amtB: Number(f.amtB) / 1e6, round: Number(f.round), winsA: Number(f.winsA), winsB: Number(f.winsB),
    result: Number(f.result), ko: f.ko, bell: Number(f.bell), kind: '' };
  if (f.ko) { // KO, TKO or one-hit KO: the ko flag is true for all three
    try { v.kind = ['', 'ko', 'tko', 'out'][Number(await c.finishKind((BigInt(card) << 64n) | BigInt(idx)))] || ''; } catch (e) { /* contracts before knockdowns */ }
  }
  infoCache.set(key, { at: Date.now(), v });
  if (infoCache.size > 500) infoCache.delete(infoCache.keys().next().value);
  return v;
}

/** Title and description for a fight's link preview. */
function describe(v) {
  const vs = `${v.A} vs ${v.B}`, pot = v.amtA + v.amtB;
  const fmt = v.bo === 3 ? 'Best of 3' : 'One-round wildcard';
  const money = pot > 0 ? `${usd(pot)} wagered (${v.A} ${usd(v.amtA)} / ${v.B} ${usd(v.amtB)}).` : 'No wagers yet.';
  if (v.result === 1 || v.result === 2) {
    const [w, l] = v.result === 1 ? [v.A, v.B] : [v.B, v.A];
    const sc = v.bo === 3 ? ` ${Math.max(v.winsA, v.winsB)}-${Math.min(v.winsA, v.winsB)}` : '';
    return { title: `${w} beats ${l}${v.ko ? byKo(v.kind) : sc}`, desc: `${vs}, fight #${v.idx} on Ticker Kombat, settled onchain on Base. ${money}` };
  }
  if (v.result === 3) return { title: `${vs}: no contest`, desc: `Fight #${v.idx} was called off and every stake went back. ${money}` };
  const now = Date.now() / 1000;
  let when = 'Wagers open before the bell.';
  if (v.bell && now >= v.bell) {
    const r = Math.floor((now - v.bell) / 120);
    when = r < v.bo ? (now - v.bell) % 120 < 60 ? `Round ${r + 1} is live.` : `Break before round ${r + 2}: wagers open.` : 'Scoring the last round onchain.';
  }
  return { title: `${vs}: who you got?`, desc: `${fmt}, live on Base. ${when} ${money} Back a side with USDC.` };
}

const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** web/index.html with the preview tags rewritten for one fight, plus window.TKFIGHT for the page. */
function render(html, link, v) {
  const idx = v ? v.idx : link.idx;
  const url = SITE + (idx === null ? `/fight/${link.card}` : pathOf(link.rounds, link.card, idx));
  const d = v ? describe(v) : { title: 'A live fight on Ticker Kombat', desc: 'Tokenized stocks fight live on Base. Price ticks throw the punches. Back a side with USDC.' };
  const meta = (re, val) => { html = html.replace(re, (m, a, b) => a + attr(val) + b); };
  meta(/(<title>)[^<]*(<\/title>)/, v ? `${d.title} · Ticker Kombat` : d.title);
  for (const k of ['og:title', 'twitter:title']) meta(new RegExp(`(<meta (?:property|name)="${k}" content=")[^"]*(")`), d.title);
  for (const k of ['og:description', 'twitter:description', 'description']) meta(new RegExp(`(<meta (?:property|name)="${k}" content=")[^"]*(")`), d.desc);
  meta(/(<meta property="og:url" content=")[^"]*(")/, url);
  // the fight's own card: both fighters in the ring with the score and pot (fightcard.js). The version makes X and
  // Discord fetch a fresh one as the fight moves on (they cache images by URL); a settled fight's never changes.
  let gifUrl = null;
  if (v && idx !== null) {
    const ver = v.result ? `r${v.result}${v.ko ? 'k' + (v.kind || '') : ''}-${Math.round((v.amtA + v.amtB) * 100)}` : `${Math.floor(Date.now() / 60000)}-${Math.round((v.amtA + v.amtB) * 100)}`;
    const img = `${SITE}/og${pathOf(link.rounds, link.card, idx)}`;
    gifUrl = `${img}.gif?v=${ver}`;
    for (const k of ['og:image', 'twitter:image']) meta(new RegExp(`(<meta (?:property|name)="${k}" content=")[^"]*(")`), `${img}.png?v=${ver}`);
    meta(/(<meta property="og:image:alt" content=")[^"]*(")/, `${v.A} and ${v.B} squaring off in the Ticker Kombat ring: ${d.title}`);
  }
  // Farcaster embeds: the button opens this fight instead of the home page, over the animated card
  html = html.replace(/(<meta name="fc:(?:miniapp|frame)" content=')([^']*)(')/g, (m, a, json, b) => {
    try {
      const j = JSON.parse(json);
      j.button.title = v && v.result ? 'See the fight' : 'Watch the fight';
      j.button.action.url = url;
      if (gifUrl) j.imageUrl = gifUrl;
      return a + JSON.stringify(j).replace(/'/g, '&#39;') + b;
    } catch (e) { return m; }
  });
  const boot = JSON.stringify({ c: link.rounds, card: link.card, idx: v ? v.idx : link.idx });
  return html.replace('<meta charset="utf-8">', (m) => `${m}\n<script>window.TKFIGHT=${boot.replace(/</g, '\\u003c')}</script>`);
}

/** Serve a /fight/... page. Falls back to the plain home page for links it can't read. */
async function handle(req, res, url, provider) {
  const link = parse(url.pathname);
  let html;
  try { html = fs.readFileSync(INDEX, 'utf8'); } catch (e) { res.writeHead(500); return res.end('no page'); }
  if (!link) { res.writeHead(302, { Location: '/' }); return res.end(); }
  let v = null;
  try {
    // crawlers give up after a few seconds: a preview without the pot beats no preview
    v = await Promise.race([info(provider(), link), new Promise((r) => setTimeout(() => r(null), 3500))]);
  } catch (e) { console.log('[fightlink]', url.pathname, e.shortMessage || e.message); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=15' });
  res.end(render(html, link, v));
}

module.exports = { byKo, parse, describe, render, handle, info, tagOf, pathOf };
