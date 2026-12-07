// Every Ticker Kombat contract on Base mainnet, in one place.
//
// The live KombatRounds / KombatMarathon come from the ROUNDS / MARATHON env vars on Render (the same
// ones the keepers use), falling back to the defaults below. Retired contracts stay listed so players
// can still see, and claim, bets they placed on them.
//
// After a redeploy: set the new address in Render (ROUNDS or MARATHON), update the default here, and
// move the old address into `retired`. The pages read this list from GET /api/contracts.
const ROUNDS_DEFAULT = '0xbafdca1211f86f955b56ceaa56093136c82e9d3f'; // mid-round KOs (a round ends the second its lead reaches the KO) + wildcard knockdowns; knockdowns, TKOs, one-hit KOs; equal shares, 5% fee; deployed Dec 7 2026
const MARATHON_DEFAULT = '0xa6f810a42b577e76ffb2f0e9542c2223b18232b7';
const ARENA_DEFAULT = '0x938bc45ef6c0ad5b50a72b6c8528da0b6bcfcb3e';

const RETIRED = {
  rounds: [
    '0x80da8bf62091a2a3346d8010c785b82d355942c4', // knockdowns, TKOs, one-hit KOs (replaced by mid-round KOs + wildcard knockdowns; drained via ROUNDS_DRAIN)
    '0x010dbe357455a08693b4d13ed6784e7a934b8910', // equal shares, 5% fee (replaced by knockdowns; drained via ROUNDS_DRAIN)
    '0x90e3f99a9151aee3f72a23651890991b74dbc8b2', // rotating cards + WETH bridges, 2x/0.67x late-bet weights, 3% fee (replaced by equal shares; drained via ROUNDS_DRAIN)
    '0xc2e3f3a25e89b09bed63c0c06f8342c9b2868298', // single-pool start-to-end scoring, owner-only cards (replaced by curator card rotation + WETH bridge pools)
    '0x02898c270050efadf610ac041fa01fa87ea87576', // fixed windows, TWAP-halves scoring (replaced by single-pool start-to-end + margin tie-break)
    '0x4a19b861cd2f99fc9662d8154340bb337ef588ed', // auto-payouts, 3-min keeper grace; scored on keeper time (replaced by fixed windows)
    '0x5d30fe84a7e26ae3faca1896cbda4be850f28881', // auto-payouts, 15s keeper grace (never used)
    '0x06ffab216e0245d12665a8b7a32c706057c92a41', // first deploy, claim by hand (no auto-payouts)
  ],
  marathon: [
    '0x237dbd608d1647311e869244cbeb5d7f90cce53e', // first deploy, claim by hand (no auto-payouts)
  ],
};
// Contracts without claimForMany: refunds and wins there are only paid when the player claims.
const MANUAL_ONLY = ['0x06ffab216e0245d12665a8b7a32c706057c92a41', '0x237dbd608d1647311e869244cbeb5d7f90cce53e', ARENA_DEFAULT];

// Marathon is built but not public yet: its nav link and "Watch the race" stay hidden until this is true
// (or MARATHON_VISIBLE=1 on Render). Wallets that already hold Marathon bets still see them on My wagers.
const MARATHON_VISIBLE = process.env.MARATHON_VISIBLE ? process.env.MARATHON_VISIBLE === '1' : false;

const lc = (a) => String(a || '').trim().toLowerCase();
const ok = (a) => /^0x[0-9a-f]{40}$/.test(lc(a));
const uniq = (xs) => [...new Set(xs.filter(ok).map(lc))];

/** Earlier Rounds contracts still being drained after a redeploy (Render env ROUNDS_DRAIN, comma-separated). */
function drainRounds() {
  const live = ok(process.env.ROUNDS) ? lc(process.env.ROUNDS) : ROUNDS_DEFAULT;
  return uniq(String(process.env.ROUNDS_DRAIN || '').split(',')).filter((a) => a !== live);
}

function contracts() {
  const rounds = ok(process.env.ROUNDS) ? lc(process.env.ROUNDS) : ROUNDS_DEFAULT;
  const marathon = ok(process.env.MARATHON) ? lc(process.env.MARATHON) : MARATHON_DEFAULT;
  const arena = ok(process.env.ARENA) ? lc(process.env.ARENA) : ARENA_DEFAULT;
  return {
    rounds: { live: rounds, all: uniq([rounds, ROUNDS_DEFAULT, ...drainRounds(), ...RETIRED.rounds]) },
    marathon: { live: marathon, all: uniq([marathon, MARATHON_DEFAULT, ...RETIRED.marathon]) },
    arena: { live: arena, all: uniq([arena, ARENA_DEFAULT]) },
    manualOnly: uniq(MANUAL_ONLY),
    marathonVisible: MARATHON_VISIBLE,
  };
}

/** 'rounds' | 'marathon' | 'arena' | '' for a contract address. */
function kindOf(addr) {
  const a = lc(addr), c = contracts();
  for (const k of ['rounds', 'marathon', 'arena']) if (c[k].all.includes(a)) return k;
  return '';
}

/** Every contract with player bets, for log scans. */
function allContracts() {
  const c = contracts();
  return uniq([...c.rounds.all, ...c.marathon.all, ...c.arena.all]);
}

module.exports = { contracts, kindOf, allContracts, drainRounds };
