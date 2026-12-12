// Early stoppages for KombatRounds: ends a fight the moment its pools show a TKO or one-hit KO (and, on contracts
// with midRoundKo(), a lead that reaches the card's KO mid-round), instead of when
// the round's minute is over. The contract decides (stoppage(id, second) re-reads the pools' per-second oracle
// history and reverts with NoStoppage unless the rules are met), so the keeper can only bring a stoppage
// forward, never invent or hide one. Each check is a free eth_call; a transaction goes out only when the
// contract agrees. A stoppage the keeper misses is still found by the round's checkpoint.
const { ethers } = require('ethers');

const ABI = [
  'function status(uint256) view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function stoppage(uint256 id, uint256 sec)',
  'function kdBps() view returns (uint16)',
  'function wildcardKnockdowns() view returns (bool)',
  'function midRoundKo() view returns (bool)',
  'function finishKind(uint256) view returns (uint8)',
];
const LEG = 30, BREAK = 60;

/** Which second of a round's scoring minute is the latest one fully over, or -1 outside the minute (and its last second). */
function latestSecond(now, bell, round) {
  const s = bell + round * (2 * LEG + BREAK);
  const k = Math.floor(now - s) - 1;
  return k >= 1 && k < 2 * LEG ? k : -1;
}

/** Does this contract score knockdowns? (Contracts from before knockdowns have no kdBps.) Cached per address. */
const support = new Map();
async function supportsKnockdowns(rounds, provider) {
  const k = rounds.toLowerCase();
  if (!support.has(k)) {
    support.set(k, new ethers.Contract(rounds, ABI, provider).kdBps().then((v) => Number(v) > 0, () => false));
  }
  return support.get(k);
}

/** Does this contract also score KOs and knockdowns on wildcards (one-round cards)? Dec 2026 on. Cached per address. */
const wildSupport = new Map();
async function supportsWildcardKnockdowns(rounds, provider) {
  const k = rounds.toLowerCase();
  if (!wildSupport.has(k)) {
    wildSupport.set(k, new ethers.Contract(rounds, ABI, provider).wildcardKnockdowns().then((v) => !!v, () => false));
  }
  return wildSupport.get(k);
}

/** Does this contract end a round the second its lead reaches the KO (not only at the bell)? Dec 6 2026 on. Cached. */
const lkoSupport = new Map();
async function supportsMidRoundKo(rounds, provider) {
  const k = rounds.toLowerCase();
  if (!lkoSupport.has(k)) {
    lkoSupport.set(k, new ethers.Contract(rounds, ABI, provider).midRoundKo().then((v) => !!v, () => false));
  }
  return lkoSupport.get(k);
}

const wildOf = new WeakMap(); // contract object -> Promise<bool>, asked once per keeper

/** Does a card get KOs and knockdowns on this contract? Main cards with a KO lead always; wildcards on newer contracts. */
const cardHasKo = (k, wild) => k.ko > 0n && (k.bo === 3 || !!wild);

/**
 * One pass: for each live main card whose staked fight is in a scoring minute, ask the contract whether it has
 * a stoppage up to the latest finished second, and send it if so. `state` keeps the last second tried per fight.
 */
const odd = new Set(); // fights whose stoppage check failed oddly (logged once)

// The arena's /api/stoppage check can see a stoppage before the keeper's own pass does (a pass may be busy with
// another card's checkpoint). The keeper registers a sender here; a yes from the arena's check asks it to send now.
const senders = new Map(); // rounds address (lowercase) -> (id, sec) => Promise
function onStoppage(rounds, fn) { senders.set(String(rounds).toLowerCase(), fn); }
function nudge(rounds, id, sec) {
  const fn = senders.get(String(rounds).toLowerCase());
  if (fn) Promise.resolve().then(() => fn(BigInt(id), BigInt(sec))).catch(() => {});
}

/** Is any round of a card whose fight's first bell is `bell` in its scoring minute at chain time `now`? */
const scoringNow = (now, bell, bo) => { for (let r = 0; r < Math.max(1, bo); r++) if (latestSecond(now, bell, r) >= 0) return true; return false; };

async function checkStoppages({ contract, provider, book, state, log = console.log, board = null, watch = null }) {
  if (!wildOf.has(contract)) {
    wildOf.set(contract, typeof contract.wildcardKnockdowns === 'function' ? contract.wildcardKnockdowns().then((v) => !!v, () => false) : Promise.resolve(false));
  }
  const wild = await wildOf.get(contract);
  // each candidate card with its current fight: [card, fight id, fight]
  let now, rows = [];
  if (watch) {
    // the keeper's fight watch already holds each staked fight as of its latest event (re-read on every Backed,
    // RoundDone, Stoppage, Settled, and every 10s), and the chain's clock: the only request left is the stoppage ask
    now = Math.floor(watch.now());
    const cards = new Map((await book.live()).map((k) => [k.i, k]));
    rows = watch.staked().map((x) => [cards.get(x.card), x.id, x.f]).filter(([k]) => k && cardHasKo(k, wild));
  } else if (board) {
    // the shared fight board (keeper/board.js): every live card's status in one call, and getFight (one more call)
    // only for cards that are in a scoring minute right now: the only time a stoppage can be asked for
    const snap = await board.read({ maxAgeMs: 1000 });
    now = snap.now;
    const cand = snap.cards.filter((k) => cardHasKo(k, wild) && k.status && scoringNow(now, k.status.bell, k.bo));
    if (!cand.length) return 0;
    const fm = await board.fights(cand.map((k) => k.status.id), { maxAgeMs: 1000 });
    rows = cand.map((k) => [k, k.status.id, fm.get(k.status.id.toString())]).filter((x) => x[2]);
  } else {
    const cards = (await book.live()).filter((k) => cardHasKo(k, wild));
    if (!cards.length) return 0;
    const head = await provider.getBlock('latest');
    now = Number(head.timestamp);
    for (const k of cards) {
      const st = await contract.status(k.i);
      rows.push([k, st.id, await contract.getFight(st.id)]);
    }
  }
  let sent = 0;
  for (const [, id, f] of rows) {
    if (Number(f.result) !== 0 || f.amtA === 0n || f.amtB === 0n) continue;
    const sec = latestSecond(now, Number(f.bell), Number(f.round));
    if (sec < 0) continue;
    const key = id.toString();
    if ((state.get(key) ?? -1) >= sec) continue;
    state.set(key, sec);
    try {
      await contract.stoppage.staticCall(id, sec);
    } catch (e) {
      // NoStoppage (or the RPC hiccuped: the next pass tries again). Anything but a plain revert is logged, once a fight.
      if (!(e && (e.code === 'CALL_EXCEPTION' || /revert/i.test(String(e.message)))) && !odd.has(key)) {
        odd.add(key); log(`[keeper] stoppage check ${key} at second ${sec} failed:`, (e && (e.shortMessage || e.message)) || e);
      }
      continue;
    }
    const est = await contract.stoppage.estimateGas(id, sec);
    const tx = await contract.stoppage(id, sec, { gasLimit: (est * 3n) / 2n + 50000n });
    log(`[keeper] stoppage ${key} at second ${sec} tx ${tx.hash}`);
    await tx.wait(1, 30000);
    sent++;
  }
  if (state.size > 200) for (const x of [...state.keys()].slice(0, state.size - 100)) state.delete(x);
  return sent;
}

/** For the arena: would the contract stop this fight at this second right now? true / false (null = couldn't ask). */
// Every viewer of a fight asks the same question at the same second: one answer per fight and second, shared.
const asked = new Map(); // "rounds:id:sec" -> { at, p }
function wouldStop(rounds, provider, id, sec) {
  const k = `${String(rounds).toLowerCase()}:${id}:${sec}`, hit = asked.get(k);
  if (hit && Date.now() - hit.at < 3000) return hit.p;
  const p = wouldStopNow(rounds, provider, id, sec);
  asked.set(k, { at: Date.now(), p });
  p.then((v) => { if (v === null) asked.delete(k); }, () => asked.delete(k));
  if (asked.size > 500) for (const x of [...asked.keys()].slice(0, 250)) asked.delete(x);
  return p;
}
async function wouldStopNow(rounds, provider, id, sec) {
  const c = new ethers.Contract(rounds, ABI, provider);
  const board = require('./board').existing(rounds); // the keeper's shared fight reads, when it runs here
  // The keeper usually lands the stoppage first (it checks every 2s; the arena asks a few seconds late). The
  // contract's stoppage() refuses a fight that is already over, which used to come back as "no": the screen said
  // STILL STANDING on a fight the contract had already stopped. A fight already stopped is a yes.
  try {
    const f = (board && await board.fight(BigInt(id), { maxAgeMs: 1500 })) || await c.getFight(BigInt(id));
    if (Number(f.result) !== 0) {
      let k = 0;
      try { k = Number(await c.finishKind(BigInt(id))); } catch (e) { /* contracts before knockdowns */ }
      return k > 0;
    }
  } catch (e) { /* couldn't read the fight: ask the stoppage itself below */ }
  try {
    await c.stoppage.staticCall(BigInt(id), BigInt(sec));
    nudge(rounds, id, sec); // the contract would stop it: make sure the keeper sends it now
    return true;
  } catch (e) {
    if (e && (e.code === 'CALL_EXCEPTION' || /revert/i.test(String(e.message)))) return false;
    return null;
  }
}

module.exports = { scoringNow, checkStoppages, wouldStop, onStoppage, nudge, supportsKnockdowns, supportsWildcardKnockdowns, supportsMidRoundKo, cardHasKo, latestSecond, ABI };
