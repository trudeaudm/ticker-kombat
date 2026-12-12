// House seed: when a fight or race has bets on only one side shortly before its bell, a funded
// house wallet backs the empty side with a small stake so the lone player gets a real contest
// instead of a refund. It also claims back whatever the house wins or is refunded.
//
// Env (set on Render): HOUSE_PRIVATE_KEY (a wallet holding USDC + a little ETH on Base),
// HOUSE_SEED (USDC per seed, default 0.5), HOUSE_DAILY_CAP (USDC per UTC day, default 10).
//
// Logs: "[house] alive …" every 10 minutes with balances, "[house] … is one-sided" when it acts,
// and "[house] <section> error" when an RPC call or transaction fails.
const { ethers } = require('ethers');
const { attribute } = require('./builder');
const SD = require('./shutdown'); // graceful shutdown: no new pass once SIGTERM arrives
const { cardBook } = require('./cards');
const { gasGuard } = require('./gas');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ERC20 = [
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
];
const ROUNDS_ABI = [
  'function cardCount() view returns (uint256)',
  'function status(uint256) view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB)',
  'function getFight(uint256) view returns (tuple(uint128 amtA, uint128 amtB, uint128 shA, uint128 shB, uint8 round, uint8 stage, uint8 winsA, uint8 winsB, uint8 result, bool ko, uint64 bell, int256 lastA, int256 lastB))',
  'function back(uint256 card, uint256 index, uint8 side, uint256 amount)',
  'function claimable(uint256, address) view returns (uint256)',
  'function resultOf(uint256) view returns (uint8)',
  'function claim(uint256)',
];
const MARATHON_ABI = [
  'function trackCount() view returns (uint256)',
  'function getTrack(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore, uint64 sigma, bool live)',
  'function races(uint256) view returns (uint64 start, uint64 end, uint64 close, uint64 sigma, uint8 stage, uint8 result, uint128 stakeA, uint128 stakeB, uint128 ticketsA, uint128 ticketsB, int256 scoreA, int256 scoreB)',
  'function back(uint256 track, uint256 epoch, uint8 side, uint256 amount, uint256 minTickets)',
  'function claimable(uint256, address) view returns (uint256)',
  'function resultOf(uint256) view returns (uint8)',
  'function claim(uint256)',
];

const MASK = (1n << 64n) - 1n;
const SEED_FROM = 120; // seed a one-sided fight in its last 2 minutes before the bell…
const SEED_UNTIL = 6; // …but not in the last 6s, so the bet lands in time
const CLAIM_EVERY = 30000; // how often to check whether a seed has paid out (its fight takes minutes to finish)
const TRACKS_EVERY = 60000; // how often to re-read the Marathon tracks (they rarely change)

function startHouse({ key, rounds, marathon, rpc = 'https://mainnet.base.org', seedUsd = 0.5, dailyCapUsd = 10, everyMs = 4000, log = console.log }) {
  const provider = require('../rpcstats').provider(rpc, 'house');
  const wallet = attribute(new ethers.Wallet(key, provider), { log }); // Base builder code on every tx (keeper/builder.js)
  const usdc = new ethers.Contract(USDC, ERC20, wallet);
  const R = rounds ? new ethers.Contract(rounds, ROUNDS_ABI, wallet) : null;
  const M = marathon ? new ethers.Contract(marathon, MARATHON_ABI, wallet) : null;
  const seed = BigInt(Math.round(seedUsd * 1e6));
  const cap = BigInt(Math.round(dailyCapUsd * 1e6));
  const book = rounds ? cardBook(rounds, provider) : null;
  const board = rounds ? require('./board').fightBoard(rounds, provider, { book }) : null; // shared status / fight reads
  const guard = gasGuard(provider, wallet.address, { log }); // seeds pause while the wallet is under its ETH reserve
  const seeded = new Map(); // key -> {c, id, at, skip?, next?}  (skip: nothing to collect; kept only so it isn't seeded again)
  let tracks = [], tracksAt = 0;
  const approved = new Set();
  const errs = new Map(); // section -> count, so a flaky RPC doesn't flood the log
  let day = '', spent = 0n, busy = false, lastBeat = 0;
  log(`[house] ${wallet.address} seeds $${seedUsd} on one-sided fights in their last ${SEED_FROM}s, up to $${dailyCapUsd}/day`);

  const oops = (where, e) => {
    const n = (errs.get(where) || 0) + 1;
    errs.set(where, n);
    if (n <= 5 || n % 100 === 0) log(`[house] ${where} error (${n}):`, (e && (e.shortMessage || e.message)) || e);
  };
  const budget = () => {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== day) { day = d; spent = 0n; }
    return spent + seed <= cap;
  };
  const ensureApproval = async (c) => {
    if (approved.has(c.target)) return;
    const a = await usdc.allowance(wallet.address, c.target);
    if (a < cap * 10n) {
      const tx = await usdc.approve(c.target, cap * 1000n);
      log(`[house] approving USDC for ${c.target} tx ${tx.hash}`);
      await tx.wait(1, 60000);
    }
    approved.add(c.target);
  };
  const heartbeat = async () => {
    if (Date.now() - lastBeat < 10 * 60 * 1000) return;
    lastBeat = Date.now();
    try {
      const [bal, eth] = await Promise.all([usdc.balanceOf(wallet.address), provider.getBalance(wallet.address)]);
      budget();
      log(`[house] alive · $${(Number(bal) / 1e6).toFixed(2)} USDC · ${ethers.formatEther(eth).slice(0, 8)} ETH · seeded $${(Number(spent) / 1e6).toFixed(2)} of $${dailyCapUsd} today`);
      if (eth === 0n) log('[house] WARNING: no ETH for gas, the house cannot bet');
      if (bal < seed) log('[house] WARNING: not enough USDC to seed');
    } catch (e) { oops('heartbeat', e); }
  };
  const place = async (label, c, args, idKey, id) => {
    if (seeded.has(idKey)) return;
    if (!budget()) { log(`[house] skip ${label}: daily cap $${dailyCapUsd} reached`); seeded.set(idKey, { c, id, at: Date.now(), skip: true }); return; }
    if ((await usdc.balanceOf(wallet.address)) < seed) { log(`[house] skip ${label}: out of USDC`); return; }
    if (!(await guard.extrasOk())) return; // low on ETH: keep it for checkpoints and refunds
    log(`[house] ${label} is one-sided, backing the other side`);
    try {
      await ensureApproval(c);
      const est = await c.back.estimateGas(...args); // a bet in a break may also score the round that just ended
      const tx = await c.back(...args, { gasLimit: (est * 3n) / 2n + 50000n });
      seeded.set(idKey, { c, id, at: Date.now() });
      spent += seed;
      log(`[house] seeded ${label} with $${Number(seed) / 1e6} tx ${tx.hash}`);
      guard.spent();
      await tx.wait(1, 30000);
    } catch (e) {
      log('[house] seed failed, will retry while betting is open:', (e && (e.shortMessage || e.message)) || e);
    }
  };

  const tick = async () => {
    if (busy || SD.stopping) return;
    busy = true; SD.hold(1);
    try {
      await heartbeat();
      const now = Math.floor(Date.now() / 1000);
      if (R) {
        try {
          // A one-sided fight has a wager, so the keeper's fight watch (keeper/watch.js, contract events + 10s sweep) already
          // knows it: no reads of its own until it is about to seed, and then one fresh read of that fight.
          const W = require('./watch').existing(rounds);
          const rows = W ? W.staked().filter((x) => Number(x.f.result) === 0 && Number(x.f.round) === 0 && (x.f.amtA === 0n) !== (x.f.amtB === 0n))
            .map((x) => ({ card: x.card, s: { id: x.id, bell: Number(x.f.bell), open: true } }))
            : (await board.read({ maxAgeMs: 4000 })).cards.map((k) => ({ card: k.i, s: k.status })); // every live card's status, shared
          for (const { card, s } of rows) { // retired cards take no wagers
            if (!s) continue;
            const left = Number(s.bell) - now;
            if (!s.open || left > SEED_FROM || left < SEED_UNTIL) continue;
            if (seeded.has('r' + s.id)) continue;
            const f = await board.fight(s.id, { maxAgeMs: W ? 0 : 4000 });
            if (!f) continue;
            if (Number(f.round) !== 0) continue;
            const a = BigInt(f.amtA), b = BigInt(f.amtB);
            if ((a === 0n) === (b === 0n)) continue; // nobody, or both sides already
            if (seeded.has('r' + s.id)) continue;
            await place(`fight ${card}:${s.id & MASK} (${left}s to bell)`, R, [card, s.id & MASK, a === 0n ? 0 : 1, seed], 'r' + s.id, s.id);
            board.invalidate();
          }
        } catch (e) { oops('rounds', e); }
      }
      if (M) {
        try {
          if (Date.now() - tracksAt > TRACKS_EVERY) {
            const n = Number(await M.trackCount());
            const list = [];
            for (let t = 0; t < n; t++) list.push(await M.getTrack(t));
            tracks = list;
            tracksAt = Date.now();
          }
          for (let t = 0; t < tracks.length; t++) {
            const tr = tracks[t];
            if (!tr.live) continue;
            const period = BigInt(tr.period), phase = BigInt(tr.phase), nowB = BigInt(now);
            const epoch = nowB > phase ? (nowB - phase + period - 1n) / period : 0n; // next start at or after now
            const start = epoch * period + phase;
            const left = Number(start - nowB);
            if (left > SEED_FROM || left < SEED_UNTIL) continue;
            const id = (BigInt(t) << 64n) | epoch;
            const r = await M.races(id);
            const a = BigInt(r.stakeA), b = BigInt(r.stakeB);
            if ((a === 0n) === (b === 0n)) continue;
            await place(`race ${t}:${epoch}`, M, [t, epoch, a === 0n ? 0 : 1, seed, 0], 'm' + id, id);
          }
        } catch (e) { oops('marathon', e); }
      }
      // collect what the house won or got refunded
      // (every CLAIM_EVERY rather than every tick; a lost seed stops being checked once its fight has a result,
      // and a fight skipped at the daily cap is never checked)
      for (const [k, S] of seeded) {
        if (Date.now() - S.at > 6 * 3600 * 1000) { seeded.delete(k); continue; }
        if (S.skip || Date.now() < (S.next || 0)) continue;
        S.next = Date.now() + CLAIM_EVERY;
        try {
          const amt = await S.c.claimable(S.id, wallet.address);
          if (amt > 0n) {
            await (await S.c.claim(S.id, { gasLimit: 200000n })).wait(1, 30000);
            log(`[house] claimed $${Number(amt) / 1e6} from ${k}`);
            seeded.delete(k);
          } else if (Number(await S.c.resultOf(S.id)) !== 0) S.skip = true; // finished with nothing to collect: lost
        } catch (e) { /* not settled yet */ }
      }
    } finally {
      busy = false; SD.hold(-1);
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

module.exports = { startHouse };
