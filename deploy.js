// Deploy window: GET /api/deploy-ok says whether now is a good time to restart the server.
//
// The site runs on one Render instance with a persistent disk, and Render can't overlap two instances that share a
// disk: a deploy stops the old server before the new one is up, so the site is away for the new server's boot
// (usually well under a minute). Wagers are safe through that (fights settle onchain, and the keeper scores missed
// rounds from the pools' oracle history when it is back), but anyone watching a fight with money on it would see
// the feed stall. So main is no longer auto-deployed: .github/workflows/deploy.yml asks this endpoint first and
// calls Render's deploy hook only when no staked fight is running or about to start.
//
// A fight is "busy" from DEPLOY_PRE_S (default 90s) before its first bell until it is settled (result set), or
// DEPLOY_LATE_S (default 300s) after its last scoring minute if the keeper hasn't settled it by then. The check
// also looks DEPLOY_CLEAR_S ahead (default 240s), because a deploy builds for a few minutes before it swaps over:
// a fight whose busy span starts within that lookahead counts as busy now.
const LEG = 30, BREAK = 60; // KombatRounds: a round scores 2*LEG seconds, with BREAK between rounds
const ABI = [
  'function status(uint256 card) view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
];
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(+v) ? Math.max(0, +v) : d);
const BOOT = Date.now() - Math.round(process.uptime() * 1000); // when this server process started

/** When a fight with first bell `bell` on a best-of-`bo` card finishes its last scoring minute (unix seconds). */
function fightEnd(bell, bo) {
  return bell + (LEG * 2 + BREAK) * (Math.max(1, bo) - 1) + LEG * 2;
}

/**
 * Pure rule, given each live card's current fight: is it a good time to deploy?
 * fights: [{ card, A, B, bo, bell, staked, result }]; now in unix seconds.
 */
function judge(fights, now, { pre = 90, late = 300, clear = 240 } = {}) {
  const busy = [];
  for (const f of fights) {
    if (!f.staked || f.result !== 0 || !(f.bell > 0)) continue; // nothing at stake, or already settled
    const end = fightEnd(f.bell, f.bo);
    const from = f.bell - pre, until = end + late;
    if (now + clear >= from && now <= until) busy.push({ card: f.card, fight: `${f.A}/${f.B}`, bell: f.bell, end, startsIn: Math.max(0, f.bell - now) });
  }
  // Earliest time the window could be clear: after every busy fight's last scoring minute (+ a little for the
  // keeper to settle it). Only a hint for the waiting job; it asks again anyway.
  const clearAt = busy.length ? Math.max(...busy.map((b) => b.end)) + 30 : now;
  return { ok: busy.length === 0, busy, clearAt, retryInS: busy.length ? Math.max(15, Math.min(120, clearAt - now)) : 0 };
}

async function deployOk({ rounds, provider, book }) {
  const now = Math.floor(Date.now() / 1000);
  const cfg = { pre: num(process.env.DEPLOY_PRE_S, 90), late: num(process.env.DEPLOY_LATE_S, 300), clear: num(process.env.DEPLOY_CLEAR_S, 240) };
  const base = { now, boot: Math.floor(BOOT / 1000), commit: process.env.RENDER_GIT_COMMIT || null, rule: cfg };
  if (process.env.DEPLOY_HOLD === '1') return { ...base, ok: false, busy: [], reason: 'DEPLOY_HOLD=1 is set on the server (deploys held by hand)', retryInS: 120 };
  if (!rounds) return { ...base, ok: true, busy: [], reason: 'no USDC rounds contract configured' };
  const { ethers } = require('ethers');
  const c = new ethers.Contract(rounds, ABI, provider);
  const board = require('./keeper/board').existing(rounds); // the keeper's shared reads, when it runs here
  if (board) {
    const snap = await board.read({ maxAgeMs: 5000 });
    const ks = snap.cards.filter((k) => k.status);
    const fm = await board.fights(ks.map((k) => k.status.id), { maxAgeMs: 5000 });
    const fights = ks.filter((k) => fm.has(k.status.id.toString())).map((k) => {
      const f = fm.get(k.status.id.toString());
      return { card: k.i, A: k.A, B: k.B, bo: k.bo, bell: Number(f.bell || k.status.bell), staked: f.amtA + f.amtB > 0n, result: Number(f.result) };
    });
    if (fights.length === snap.cards.length) { // every live card read: else ask the plain way below
      const out = judge(fights, now, cfg);
      return { ...base, ...out, reason: out.ok ? 'no staked fight running or starting soon' : `${out.busy.length} staked fight(s) running or about to start` };
    }
  }
  const live = await book.live();
  const fights = await Promise.all(live.map(async (k) => {
    const st = await c.status(k.i);
    const f = await c.getFight(st.id);
    return { card: k.i, A: k.A, B: k.B, bo: k.bo, bell: Number(f.bell || st.bell), staked: f.amtA + f.amtB > 0n, result: Number(f.result) };
  }));
  const out = judge(fights, now, cfg);
  return { ...base, ...out, reason: out.ok ? 'no staked fight running or starting soon' : `${out.busy.length} staked fight(s) running or about to start` };
}

module.exports = { deployOk, judge, fightEnd, BOOT };
