// Knockdowns, TKOs and one-hit KOs: one set of rules for the arena, the keeper's dry-run counter and the contract.
//
// Input is a round's lead, one value per second of the scoring minute: lead[i] = (stock A's dollar tick) -
// (stock B's dollar tick) during second i, read from the card's own pools exactly as KombatRounds reads them
// (the pool oracle's tickCumulative difference over that second; 1 tick is about 0.01%). Base makes 5 blocks a
// second (200ms, Denim, Nov 2026) but block.timestamp is still whole seconds, and the pool oracle writes at most one
// observation per second: the tick it records for second t is the price left by the last block stamped t. So a
// move made and undone inside one second never counts, and 1s / 2s / 10s windows are exact whole seconds.
//
// `ko` is the card's KO lead in the contract's units (1e-12 of a return; 1 tick = 1e8), so 0.10% = 1e9.
// Rules (fractions of the KO lead, in basis points of it, integer math like the contract):
//   one-hit KO  the lead swings ONE (75%) of the KO against a fighter within ONE_WIN (2) seconds: out cold, fight over
//   knockdown   the lead swings KD (33%) of the KO against a fighter within KD_WIN (1) second: they go down
//   get up      while down, the lead comes back UP (5%) of the KO from where they landed within COUNT (10) seconds
//   TKO         not up after COUNT seconds: fight over
//   bell        the scoring minute ends during the count: saved by the bell, the fight goes on
//   KO          (rules.lko, contracts with midRoundKo()) from second 9 on, the lead so far reaches the KO: the round
//               ends that second. "So far" is how the round is scored at the bell: the last SPOT (5) seconds'
//               average against the first 5 seconds' average. The bell second (59) is left to the round's scoring.
//               rules.koFrom: check from this second on (the arena re-asks after the contract said not yet).
//   rules.from  knockdowns, counts and one-hit KOs only from this second on (the arena, after the contract said a
//               fighter it saw stopped was not: it keeps watching the rest of the round instead of switching off).
// kd or one = 0 turns that rule off, as in the contract.
// At most one fighter is down at a time (a swing that would drop the other one lifts the downed fighter first).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KD = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const RULES = { kd: 3300, one: 7500, up: 500, count: 10, kdWin: 1, oneWin: 2, lko: false, koFrom: 0 };
  const SPOT = 5, LAST = 59; // seconds averaged at each end of a round; the bell second
  const TICK = 1e8; // contract units per tick

  // Is a swing of `t` ticks at least `bps` basis points of the KO lead `ko`? Exact for realistic sizes.
  const atLeast = (t, ko, bps) => bps > 0 && t * TICK * 1e4 >= ko * bps;

  /**
   * @param {number[]} lead per-second lead of A over B, in ticks, for the seconds of the round seen so far
   * @param {number} ko the card's KO lead in 1e-12 units (0 = no knockdowns)
   * @param {object} [rules] overrides for RULES
   * @param {boolean} [closed] true once the whole minute is in (a fighter still down then is saved by the bell)
   * @returns {{events: {s:number, kind:string, who:'a'|'b', swing?:number}[], end: null|{s:number, kind:'ko'|'tko'|'out', winner:'a'|'b'}, down: null|{who:'a'|'b', s:number, level:number}}}
   */
  function scan(lead, ko, rules, closed) {
    const R = { ...RULES, ...(rules || {}) };
    const events = [];
    let down = null;
    if (!(ko > 0) || !lead || lead.length < 2) return { events, end: null, down };
    const other = (w) => (w === 'a' ? 'b' : 'a');
    // the largest swing against `who` (positive = bad for them) at second i, over the last `win` seconds
    const swing = (i, win, who) => {
      let m = -Infinity;
      for (let j = Math.max(0, i - win); j < i; j++) {
        const d = lead[i] - lead[j];
        const v = who === 'a' ? -d : d;
        if (v > m) m = v;
      }
      return m;
    };
    for (let i = 1; i < lead.length; i++) {
      if (!Number.isFinite(lead[i])) continue;
      const kdOn = i >= (R.from || 0);
      // 1) one-hit KO: the bigger of the two swings, A checked first on an exact tie
      const oa = swing(i, R.oneWin, 'a'), ob = swing(i, R.oneWin, 'b');
      const hitA = atLeast(oa, ko, R.one), hitB = atLeast(ob, ko, R.one);
      if (kdOn && (hitA || hitB)) {
        const who = hitA && (!hitB || oa >= ob) ? 'a' : 'b';
        events.push({ s: i, kind: 'out', who, swing: who === 'a' ? oa : ob });
        return { events, end: { s: i, kind: 'out', winner: other(who) }, down: null };
      }
      // 1b) mid-round KO: the lead so far (5-second averages at each end) reaches the KO
      if (R.lko && i >= Math.max(2 * SPOT - 1, R.koFrom || 0) && i < LAST) {
        let run = 0; // ticks x SPOT
        for (let j = 0; j < SPOT; j++) run += lead[i - j] - lead[j];
        if (Number.isFinite(run) && atLeast(Math.abs(run), ko * SPOT, 1e4)) {
          const who = run > 0 ? 'b' : 'a';
          events.push({ s: i, kind: 'ko', who, lead: run / SPOT });
          return { events, end: { s: i, kind: 'ko', winner: other(who) }, down: null };
        }
      }
      if (!kdOn) continue;
      // 2) the count: up if the lead came back far enough from where they landed, else out at the tenth second
      if (down) {
        const back = down.who === 'a' ? lead[i] - down.level : down.level - lead[i];
        if (atLeast(back, ko, R.up)) {
          events.push({ s: i, kind: 'up', who: down.who });
          down = null;
          continue; // a fighter can't rise and be dropped in the same second
        }
        if (i - down.s >= R.count) {
          events.push({ s: i, kind: 'tko', who: down.who });
          return { events, end: { s: i, kind: 'tko', winner: other(down.who) }, down: null };
        }
        continue;
      }
      // 3) knockdown
      const ka = swing(i, R.kdWin, 'a'), kb = swing(i, R.kdWin, 'b');
      const dA = atLeast(ka, ko, R.kd), dB = atLeast(kb, ko, R.kd);
      if (dA || dB) {
        const who = dA && (!dB || ka >= kb) ? 'a' : 'b';
        events.push({ s: i, kind: 'down', who, swing: who === 'a' ? ka : kb });
        down = { who, s: i, level: lead[i] };
      }
    }
    if (down && closed) {
      events.push({ s: lead.length, kind: 'bell', who: down.who });
      down = null;
    }
    return { events, end: null, down };
  }

  /** Per-second ticks from cumulative tick readings taken one second apart (cum[i] at round start + i). */
  function perSecond(cum) {
    const out = [];
    for (let i = 1; i < cum.length; i++) out.push(Number(cum[i] - cum[i - 1]));
    return out;
  }

  /**
   * Per-second tick from a timeline of [blockTimestamp, tickAfterThatBlock] (ascending), as the oracle records it:
   * during second t the tick is the one left by the last block stamped at or before t.
   */
  function tickAt(L, t) {
    if (!L || !L.length) return null;
    let lo = 0, hi = L.length - 1, k = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (L[m][0] <= t) { k = m; lo = m + 1; } else hi = m - 1; }
    return L[Math.max(0, k)][1];
  }

  return { RULES, SPOT, scan, perSecond, tickAt };
});
