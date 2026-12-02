// Card rotation for KombatRounds. At most MAX_LIVE cards (default 4) are live at once. A card whose wager
// window passes with no stakes at all rotates out, and the best pair not already on a card rotates in, so the
// USDC fight card keeps changing and wildcards get a turn. Runs as the contract's curator (the keeper wallet):
// it can add cards and switch idle ones on/off, nothing else, and the contract refuses to retire a card whose
// current fight has stakes.
//
// Candidates come from the roster: each stock's ONE pool (its busiest Uniswap v3 / Slipstream pool, quoted in USDC
// or in WETH / cbBTC with that token's USDC pool as a "bridge" so the contract scores it in dollars; the same pool
// the arena and points fights use). A main card pairs two main-tier stocks (best of three, KO at
// KO_BPS, default 0.10%); a wildcard pairs thinner stocks for a single round. At most one card rotates per check, and a pair that
// rotated out can't come back for COOLDOWN_MIN minutes.
//
// Only stocks in FIGHTERS (when set) are in the roster, and when PAIRS is set only those pairs rotate in.
// Env: KO_BPS (default 10) sets the KO lead on new main cards. ROTATE=off disables it. ROTATE_IDLE_WINDOWS (default 1) empty 5-minute windows before a card rotates out.
const { ethers } = require('ethers');

const ABI = [
  'function cardCount() view returns (uint256)',
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function current(uint256) view returns (uint256 cur, uint256 bell)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function curator() view returns (address)',
  'function owner() view returns (address)',
  'function maxLive() view returns (uint256)',
  'function liveCount() view returns (uint256)',
  'function addCard(address,address,address,address,bytes8,bytes8,uint8,uint64) returns (uint256)',
  'function addCardVia(address[2],address[2],address[2],bytes8[2],uint8,uint64) returns (uint256)',
  'function getBridges(uint256) view returns (address,address)',
  'function setCardLive(uint256,bool)',
];
const POOL_ABI = [
  'function slot0() view returns (uint160, int24, uint16, uint16, uint16)',
  'function increaseObservationCardinalityNext(uint16)',
];
const OBS = 500; // oracle slots a scored pool needs (about 15 minutes of history), as in DeployRounds
// Round lead that is a KO on best-of-three cards, in basis points (env KO_BPS, default 10 = 0.10%).
// Contract units: 1e12 = 100%, so 1 bp = 1e8. Typical one-minute leads are 2-5 bp, so 10 bp fires on the big swings.
const KO_BPS = Math.max(1, Math.min(10000, Number(process.env.KO_BPS) || 10));
const KO_MAIN = BigInt(Math.round(KO_BPS)) * 10n ** 8n;
const b8 = (s) => ethers.zeroPadBytes(ethers.toUtf8Bytes(String(s).slice(0, 8)), 8);
const s8 = (h) => ethers.toUtf8String(ethers.getBytes(h)).replace(/\0+$/, '');

// Pick the next pair from the roster: two stocks not on a live card and not cooling down.
// Wildcard when no wildcard is live (and there are thin stocks to use), else the best main pair.
function pickPair(roster, live, cooling, pairs = null) {
  const busy = new Set(live.flatMap((c) => [c.A, c.B]));
  const ok = (x) => x.pair && x.addr && x.tier !== 'none' && !busy.has(x.t);
  const main = roster.filter((x) => ok(x) && x.tier === 'main').sort((a, b) => (b.tx1h || 0) - (a.tx1h || 0) || b.liq - a.liq);
  const wild = roster.filter((x) => ok(x) && x.tier === 'wild').sort((a, b) => (b.tx1h || 0) - (a.tx1h || 0) || b.liq - a.liq);
  const key = (a, b) => [a.t, b.t].sort().join('/');
  const first = (list, bo) => {
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const k = key(list[i], list[j]);
      if (!cooling.has(k) && (!pairs || pairs.has(k))) return { A: list[i], B: list[j], bo };
    }
    return null;
  };
  const wildLive = live.some((c) => c.bo === 1);
  if (!wildLive && wild.length) {
    const w = first(wild, 1) || first([...wild, ...main], 1);
    if (w) return w;
  }
  return first(main, 3) || first([...main, ...wild], 1);
}

function startRotation({ rounds, key, roster, pairs = null, rpc = 'https://mainnet.base.org', everyMs = 60000, idleWindows = 1, cooldownMin = 30, log = console.log }) {
  const provider = new ethers.JsonRpcProvider(rpc, 8453, { staticNetwork: true });
  const wallet = new ethers.Wallet(key, provider);
  const c = new ethers.Contract(rounds, ABI, wallet);
  const idle = new Map(); // card -> { bell, empty }  (consecutive empty windows seen)
  const cooling = new Map(); // "A/B" -> until (ms)
  let busy = false, warned = false;

  const send = async (fn, args, what) => {
    const est = await c[fn].estimateGas(...args);
    const tx = await c[fn](...args, { gasLimit: (est * 3n) / 2n + 30000n });
    log(`[rotate] ${what} tx ${tx.hash}`);
    await tx.wait(1, 60000);
  };
  const prepPool = async (addr) => {
    const p = new ethers.Contract(addr, POOL_ABI, wallet);
    const s = await p.slot0();
    if (Number(s[4]) >= OBS) return;
    const est = await p.increaseObservationCardinalityNext.estimateGas(OBS);
    const tx = await p.increaseObservationCardinalityNext(OBS, { gasLimit: (est * 6n) / 5n + 20000n });
    log(`[rotate] growing oracle history of ${addr} tx ${tx.hash}`);
    await tx.wait(1, 60000);
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const me = wallet.address.toLowerCase();
      let cur, own;
      try { [cur, own] = await Promise.all([c.curator(), c.owner()]); } catch (e) {
        if (!warned) log('[rotate] this Rounds contract has no curator role (deployed before card rotation); rotation is off');
        warned = true;
        return;
      }
      if (cur.toLowerCase() !== me && own.toLowerCase() !== me) {
        if (!warned) log(`[rotate] ${wallet.address} is not this contract's curator; rotation is off until the owner calls setCurator`);
        warned = true;
        return;
      }
      warned = false;
      const now = Date.now();
      for (const [k, t] of cooling) if (t < now) cooling.delete(k);
      const n = Number(await c.cardCount());
      const cards = [];
      for (let i = 0; i < n; i++) {
        const g = await c.getCard(i);
        cards.push({ i, poolA: g[0].toLowerCase(), poolB: g[1].toLowerCase(), A: s8(g[2]), B: s8(g[3]), live: g[4], bo: Number(g[5]) });
      }
      const live = cards.filter((k) => k.live);
      // count consecutive empty wager windows per live card
      let out = null;
      for (const k of live) {
        const [fi, bell] = await c.current(k.i);
        const f = await c.getFight((BigInt(k.i) << 64n) | fi);
        const staked = f.amtA + f.amtB > 0n;
        const s = idle.get(k.i) || { fi, bell: Number(bell), empty: 0 };
        if (staked || s.fi !== fi) s.empty = 0; // a staked fight, or a new fight after one finished: start counting again
        else if (Number(bell) !== s.bell) s.empty += 1; // the same empty fight's window rolled over: a cycle with no wagers
        s.fi = fi;
        s.bell = Number(bell);
        idle.set(k.i, s);
        if (!staked && s.empty >= idleWindows && (!out || s.empty > idle.get(out.i).empty)) out = k;
      }
      const max = Number(await c.maxLive());
      const room = live.length < max;
      if (!out && !room) return;
      const list = await roster();
      const keep = out ? live.filter((k) => k.i !== out.i) : live;
      const next = pickPair(list, keep, cooling, pairs);
      if (!next) return; // nothing better to bring in: leave the card up
      if (out && [next.A.t, next.B.t].sort().join('/') === [out.A, out.B].sort().join('/')) return;
      if (out) {
        await send('setCardLive', [out.i, false], `retire card ${out.i} ${out.A} vs ${out.B} (no wagers for ${idle.get(out.i).empty} window${idle.get(out.i).empty === 1 ? '' : 's'})`);
        cooling.set([out.A, out.B].sort().join('/'), now + cooldownMin * 60000);
        idle.delete(out.i);
      }
      // reuse a retired card with the same two pools, else add a new one
      const pa = String(next.A.pair).toLowerCase(), pb = String(next.B.pair).toLowerCase();
      const ba = next.A.bridge ? String(next.A.bridge).toLowerCase() : ethers.ZeroAddress, bb = next.B.bridge ? String(next.B.bridge).toLowerCase() : ethers.ZeroAddress;
      const bridgesOf = async (i) => { try { return (await c.getBridges(i)).map((x) => x.toLowerCase()); } catch (e) { return [ethers.ZeroAddress, ethers.ZeroAddress]; } };
      let old = null;
      for (const k of cards) {
        if (k.live || k.bo !== next.bo) continue;
        const [xa, xb] = await bridgesOf(k.i);
        if ((k.poolA === pa && k.poolB === pb && xa === ba && xb === bb) || (k.poolA === pb && k.poolB === pa && xa === bb && xb === ba)) { old = k; break; }
      }
      const what = `${next.A.t} vs ${next.B.t} (${next.bo === 3 ? 'best of three' : 'wildcard, one round'})`;
      if (old) {
        await send('setCardLive', [old.i, true], `bring back card ${old.i} ${old.A} vs ${old.B}`);
      } else if (ba === ethers.ZeroAddress && bb === ethers.ZeroAddress) {
        await prepPool(pa);
        await prepPool(pb);
        await send('addCard', [next.A.addr, pa, next.B.addr, pb, b8(next.A.t), b8(next.B.t), next.bo, next.bo === 3 ? KO_MAIN : 0n], `add card ${what}`);
      } else {
        // a side quoted in WETH / cbBTC is scored in dollars through its bridge pool, which needs price history too
        for (const x of new Set([pa, pb, ba, bb])) if (x !== ethers.ZeroAddress) await prepPool(x);
        await send('addCardVia', [[next.A.addr, next.B.addr], [pa, pb], [ba, bb], [b8(next.A.t), b8(next.B.t)], next.bo, next.bo === 3 ? KO_MAIN : 0n],
          `add card ${what}, priced in dollars via ${[ba, bb].filter((x) => x !== ethers.ZeroAddress).join(' and ')}`);
      }
    } catch (e) {
      log('[rotate] error:', (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false;
    }
  };
  log(`[rotate] ${wallet.address} rotating cards on ${rounds} (idle after ${idleWindows} empty window${idleWindows === 1 ? '' : 's'})`);
  setTimeout(tick, 15000);
  return setInterval(tick, everyMs);
}

module.exports = { startRotation, pickPair };
