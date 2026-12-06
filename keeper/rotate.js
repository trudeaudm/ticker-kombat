// Card rotation for KombatRounds. At most MAX_LIVE cards (default 4) are live at once. A card whose wager
// window passes with no stakes at all rotates out, and the best pair not already on a card rotates in, so the
// USDC fight card keeps changing and wildcards get a turn. Runs as the contract's curator (the keeper wallet):
// it can add cards and switch idle ones on/off, nothing else, and the contract refuses to retire a card whose
// current fight has stakes.
//
// Candidates come from the roster: each stock's ONE pool (its busiest Uniswap v3 / Slipstream pool, quoted in USDC
// or in WETH / cbBTC with that token's USDC pool as a "bridge" so the contract scores it in dollars; the same pool
// the arena and points fights use). A main card pairs two main-tier stocks (best of three, KO at
// KO_BPS_MAIN or a KO_BPS_PAIRS override, default 0.10%); a wildcard pairs thinner stocks for a single round. At most one card rotates per check, and a pair that
// rotated out can't come back for COOLDOWN_MIN minutes.
//
// A card also rotates out once it has run ROTATE_AFTER_FIGHTS fights (default 3), as soon as its next fight has no
// stakes yet, so the matchups keep changing even when every card gets bets. With few fighters (every stock already on
// a card) one retired card could only be replaced by the same pair, so two due cards swap partners instead
// (A/B + C/D -> A/C + B/D). The next pair is the one used least recently (never-seen pairs first), then the busiest.
//
// Dollar-volume floor: a stock whose scoring pool trades under MIN_VOL5M_USD per 5 minutes (roster field volOk; see
// server.js) never rotates in, and a live card with such a stock retires as soon as its next fight has no stakes,
// even if nothing can replace it. Cards with stakes are never touched.
//
// Only stocks in FIGHTERS (when set) are in the roster, and when PAIRS is set only those pairs rotate in.
// Env: KO_BPS / KO_BPS_MAIN / KO_BPS_PAIRS set the KO lead on new main cards (see koConfig). ROTATE=off disables it. ROTATE_IDLE_WINDOWS (default 1)
// empty 5-minute windows before a card rotates out. ROTATE_AFTER_FIGHTS (default 3, 0 = never) fights before a card
// rotates out anyway. ROTATE_MAX_PER_HOUR (default 4, 0 = no cap) caps the swaps per rolling hour: each swap is two
// transactions, and with every card idle the loop used to swap a card about every minute, around the clock, which was
// most of the keeper's gas. Filling an empty slot doesn't count. Rotation also pauses while the keeper wallet is under
// its ETH reserve (keeper/gas.js), so it never retires a card it can't afford to replace.
const { ethers } = require('ethers');
const { cardBook } = require('./cards');
const { gasGuard } = require('./gas');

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
// Round lead that is a KO, in basis points, set per fight type when the keeper adds a card (the contract stores it per
// card, so changing these never touches a card that is already live; the owner's setKo does that).
//   KO_BPS        default for every main card (default 10 = 0.10%)
//   KO_BPS_MAIN   main cards (best of three); falls back to KO_BPS
//   KO_BPS_PAIRS  per-matchup overrides, e.g. "META/GOOGL:15,NVDA/SNDK:20" (either order); win over KO_BPS_MAIN,
//                 and over KO_BPS_WILDCARD on a wildcard once that is set
//   KO_BPS_WILDCARD  wildcards (one round), set on its own: the KO lead that also scales their knockdowns, TKOs and
//                 one-hit KOs. Unset or 0 = no KO and no knockdowns on wildcards. Only takes effect on a contract that
//                 scores wildcard KOs (wildcardKnockdowns(), Dec 2026); older contracts ignore a wildcard's ko. Contract units: 1e12 = 100%, so 1 bp = 1e8. Decimals like 7.5 are fine.
// Typical one-minute leads are 2-5 bp, so 10 bp fires on the big swings.
const bpsOf = (v) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? Math.min(10000, n) : null; };
function koConfig(env = process.env) {
  const main = bpsOf(env.KO_BPS_MAIN) ?? bpsOf(env.KO_BPS) ?? 10;
  const pairs = new Map();
  for (const x of String(env.KO_BPS_PAIRS || '').split(',')) {
    const [pr, v] = x.trim().toUpperCase().split(':');
    const ab = (pr || '').split('/').map((y) => y.trim());
    const b = bpsOf(v);
    if (ab.length === 2 && ab[0] && ab[1] && b) pairs.set([...ab].sort().join('/'), b);
  }
  const wild = bpsOf(env.KO_BPS_WILDCARD) ?? 0;
  return { main, pairs, wild };
}
// KO for a new card, in contract units (0 = no KO).
function koFor(cfg, A, B, bo) {
  if (bo !== 3 && !cfg.wild) return 0n; // wildcards stay KO-free until KO_BPS_WILDCARD is set
  const bps = cfg.pairs.get([A, B].sort().join('/')) ?? (bo === 3 ? cfg.main : cfg.wild);
  return BigInt(Math.round(bps * 100)) * 10n ** 6n;
}
const b8 = (s) => ethers.zeroPadBytes(ethers.toUtf8Bytes(String(s).slice(0, 8)), 8);

// Pick the next pair from the roster: two stocks not on a live card and not cooling down.
// Wildcard when no wildcard is live (and there are thin stocks to use), else a main pair. Among allowed pairs the
// least recently used one wins (recent: "A/B" -> last time it was live; never used = first), then the busiest.
function pickPair(roster, live, cooling, pairs = null, recent = null) {
  const busy = new Set(live.flatMap((c) => [c.A, c.B]));
  const ok = (x) => x.pair && x.addr && x.tier !== 'none' && x.volOk !== false && !busy.has(x.t);
  const main = roster.filter((x) => ok(x) && x.tier === 'main').sort((a, b) => (b.tx1h || 0) - (a.tx1h || 0) || b.liq - a.liq);
  const wild = roster.filter((x) => ok(x) && x.tier === 'wild').sort((a, b) => (b.tx1h || 0) - (a.tx1h || 0) || b.liq - a.liq);
  const key = (a, b) => [a.t, b.t].sort().join('/');
  const first = (list, bo) => {
    let best = null;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const k = key(list[i], list[j]);
      if (cooling.has(k) || (pairs && !pairs.has(k))) continue;
      const age = recent && recent.has(k) ? recent.get(k) : -1, act = (list[i].tx1h || 0) + (list[j].tx1h || 0);
      if (!best || age < best.age || (age === best.age && act > best.act)) best = { A: list[i], B: list[j], bo, age, act };
    }
    return best && { A: best.A, B: best.B, bo: best.bo };
  };
  const wildLive = live.some((c) => c.bo === 1);
  if (!wildLive && wild.length) {
    const w = first(wild, 1) || first([...wild, ...main], 1);
    if (w) return w;
  }
  return first(main, 3) || first([...main, ...wild], 1);
}

function startRotation({ rounds, key, roster, pairs = null, rpc = 'https://mainnet.base.org', everyMs = 60000, idleWindows = 1, afterFights = 3, cooldownMin = 30, ko = koConfig(), log = console.log, contract = null, book: book0 = null, prep = null, firstMs = 15000, maxPerHour = 4, guard }) {
  const provider = new ethers.JsonRpcProvider(rpc, 8453, { staticNetwork: true });
  const wallet = new ethers.Wallet(key, provider);
  const c = contract || new ethers.Contract(rounds, ABI, wallet); // contract / book / prep are injectable for tests
  const book = book0 || cardBook(rounds, provider); // every card's fixed details read once, live flags in one call
  const idle = new Map(); // card -> { fi, bell, empty, fi0 }  (consecutive empty windows seen; first fight seen)
  const recent = new Map(); // "A/B" -> when it was last live (card index for ones retired before this run)
  const cooling = new Map(); // "A/B" -> until (ms)
  const swaps = []; // when each recent swap happened (ms), for maxPerHour
  if (guard === undefined) guard = contract ? null : gasGuard(provider, wallet.address, { log });
  let busy = false, warned = false, capped = false;

  const send = async (fn, args, what) => {
    const est = await c[fn].estimateGas(...args);
    const tx = await c[fn](...args, { gasLimit: (est * 3n) / 2n + 30000n });
    log(`[rotate] ${what} tx ${tx.hash}`);
    await tx.wait(1, 60000);
    book.invalidate();
    if (guard) guard.spent();
  };
  const prepPool = prep || (async (addr) => {
    const p = new ethers.Contract(addr, POOL_ABI, wallet);
    const s = await p.slot0();
    if (Number(s[4]) >= OBS) return;
    const est = await p.increaseObservationCardinalityNext.estimateGas(OBS);
    const tx = await p.increaseObservationCardinalityNext(OBS, { gasLimit: (est * 6n) / 5n + 20000n });
    log(`[rotate] growing oracle history of ${addr} tx ${tx.hash}`);
    await tx.wait(1, 60000);
  });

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
      const cards = await book.all();
      const live = cards.filter((k) => k.live);
      const pk = (A, B) => [A, B].sort().join('/');
      for (const k of cards) { const q = pk(k.A, k.B); if (k.live) recent.set(q, now); else if (!recent.has(q)) recent.set(q, k.i); }
      // which live cards are due to rotate: idle for idleWindows empty windows, or run afterFights fights
      const due = [];
      const list = await roster();
      const thinOf = (k) => [k.A, k.B].filter((t) => { const r = list.find((x) => x.t === t); return r && r.volOk === false; });
      for (const k of live) {
        const [fi, bell] = await c.current(k.i);
        const f = await c.getFight((BigInt(k.i) << 64n) | fi);
        const staked = f.amtA + f.amtB > 0n;
        const s = idle.get(k.i) || { fi, bell: Number(bell), empty: 0, fi0: fi };
        if (staked || s.fi !== fi) s.empty = 0; // a staked fight, or a new fight after one finished: start counting again
        else if (Number(bell) !== s.bell) s.empty += 1; // the same empty fight's window rolled over: a cycle with no wagers
        s.fi = fi;
        s.bell = Number(bell);
        idle.set(k.i, s);
        const ran = Number(fi - s.fi0); // fights finished on this card since we started watching it
        if (staked) continue; // the contract won't retire a card whose fight has stakes; try again next window
        const thin = thinOf(k);
        if (thin.length) { due.push({ k, thin: true, why: `${thin.join(' and ')} under the $ volume floor`, score: 1e9 }); continue; }
        const why = s.empty >= idleWindows ? `no wagers for ${s.empty} window${s.empty === 1 ? '' : 's'}` : afterFights > 0 && ran >= afterFights ? `ran ${ran} fights` : null;
        if (why) due.push({ k, why, score: s.empty * 100 + ran });
      }
      due.sort((x, y) => y.score - x.score);
      const max = Number(await c.maxLive());
      const room = live.length < max;
      if (!due.length && !room) return;
      // plan: retire one due card and bring in a different pair; if the only pair left is the same one (every
      // fighter is already on a card), retire two due cards and re-pair their four fighters
      const plan = (outs) => {
        const keep = live.filter((k) => !outs.some((o) => o.k.i === k.i));
        const cool = new Map(cooling);
        for (const o of outs) cool.set(pk(o.k.A, o.k.B), Infinity);
        const adds = [];
        const want = outs.length + (room && !outs.length ? 1 : 0);
        for (let n = 0; n < want; n++) {
          const nx = pickPair(list, [...keep, ...adds.map((x) => ({ A: x.A.t, B: x.B.t, bo: x.bo }))], cool, pairs, recent);
          if (!nx) break;
          adds.push(nx);
          cool.set(pk(nx.A.t, nx.B.t), Infinity);
        }
        return adds.length ? { outs, adds } : null;
      };
      let P = null;
      if (!due.length) P = plan([]);
      else {
        P = plan([due[0]]);
        if (!P && due.length > 1) P = plan([due[0], due[1]]);
        if (P && P.outs.length === 2 && P.adds.length < 2) P = null; // never leave a slot empty for a swap that half-worked
      }
      if (!P && due[0] && due[0].thin) P = { outs: [due[0]], adds: [] }; // a thin card goes even with nothing to replace it
      if (!P) return; // nothing new to bring in: leave the cards up
      // gas: never start a swap the wallet can't finish, and keep idle swaps to a few an hour
      if (guard && !(await guard.extrasOk())) return;
      if (P.outs.length) {
        while (swaps.length && swaps[0] < now - 3600000) swaps.shift();
        if (maxPerHour > 0 && swaps.length >= maxPerHour) {
          if (!capped) log(`[rotate] ${maxPerHour} swaps in the last hour already; next one after ${new Date(swaps[0] + 3600000).toISOString().slice(11, 16)} UTC (ROTATE_MAX_PER_HOUR)`);
          capped = true;
          return;
        }
        capped = false;
        swaps.push(now);
      }
      for (const o of P.outs) {
        await send('setCardLive', [o.k.i, false], `retire card ${o.k.i} ${o.k.A} vs ${o.k.B} (${o.why})`);
        cooling.set(pk(o.k.A, o.k.B), now + cooldownMin * 60000);
        recent.set(pk(o.k.A, o.k.B), now);
        idle.delete(o.k.i);
      }
      for (const next of P.adds) {
        // reuse a retired card with the same two pools and the KO wanted now, else add a new one
        const koNext = koFor(ko, next.A.t, next.B.t, next.bo);
        const pa = String(next.A.pair).toLowerCase(), pb = String(next.B.pair).toLowerCase();
        const ba = next.A.bridge ? String(next.A.bridge).toLowerCase() : ethers.ZeroAddress, bb = next.B.bridge ? String(next.B.bridge).toLowerCase() : ethers.ZeroAddress;
        const bridgesOf = async (i) => (await book.bridges(i)).map((x) => x || ethers.ZeroAddress);
        let old = null;
        for (const k of cards) {
          if (k.live || k.bo !== next.bo || BigInt(k.ko) !== koNext || P.outs.some((o) => o.k.i === k.i)) continue;
          const [xa, xb] = await bridgesOf(k.i);
          if ((k.poolA === pa && k.poolB === pb && xa === ba && xb === bb) || (k.poolA === pb && k.poolB === pa && xa === bb && xb === ba)) { old = k; break; }
        }
        const what = `${next.A.t} vs ${next.B.t} (${next.bo === 3 ? 'best of three' : 'wildcard, one round'}${koNext ? `, KO at ${(Number(koNext) / 1e8 / 100).toFixed(2)}%` : ', no KO'})`;
        if (old) {
          await send('setCardLive', [old.i, true], `bring back card ${old.i} ${old.A} vs ${old.B}`);
        } else if (ba === ethers.ZeroAddress && bb === ethers.ZeroAddress) {
          await prepPool(pa);
          await prepPool(pb);
          await send('addCard', [next.A.addr, pa, next.B.addr, pb, b8(next.A.t), b8(next.B.t), next.bo, koNext], `add card ${what}`);
        } else {
          // a side quoted in WETH / cbBTC is scored in dollars through its bridge pool, which needs price history too
          for (const x of new Set([pa, pb, ba, bb])) if (x !== ethers.ZeroAddress) await prepPool(x);
          await send('addCardVia', [[next.A.addr, next.B.addr], [pa, pb], [ba, bb], [b8(next.A.t), b8(next.B.t)], next.bo, koNext],
            `add card ${what}, priced in dollars via ${[ba, bb].filter((x) => x !== ethers.ZeroAddress).join(' and ')}`);
        }
        recent.set(pk(next.A.t, next.B.t), now);
      }
    } catch (e) {
      log('[rotate] error:', (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false;
    }
  };
  log(`[rotate] KO on new main cards ${ko.main} bp${ko.pairs.size ? `; per pair ${[...ko.pairs].map(([k, v]) => `${k} ${v} bp`).join(', ')}` : ''}; wildcards ${ko.wild ? `${ko.wild} bp` : 'no KO'}`);
  log(`[rotate] ${wallet.address} rotating cards on ${rounds} (out after ${idleWindows} empty window${idleWindows === 1 ? '' : 's'}${afterFights > 0 ? ` or ${afterFights} fights` : ''})`);
  setTimeout(tick, firstMs);
  return setInterval(tick, everyMs);
}

module.exports = { startRotation, pickPair, koConfig, koFor };
