// House seed: when a fight or race has bets on only one side shortly before its bell, a funded
// house wallet backs the empty side with a small stake so the lone player gets a real contest
// instead of a refund. It also claims back whatever the house wins or is refunded.
//
// Env (set on Render): HOUSE_PRIVATE_KEY (a wallet holding USDC + a little ETH on Base),
// HOUSE_SEED (USDC per seed, default 0.5), HOUSE_DAILY_CAP (USDC per UTC day, default 10).
const { ethers } = require('ethers');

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
  'function claim(uint256)',
];
const MARATHON_ABI = [
  'function trackCount() view returns (uint256)',
  'function getTrack(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore, uint64 sigma, bool live)',
  'function races(uint256) view returns (uint64 start, uint64 end, uint64 close, uint64 sigma, uint8 stage, uint8 result, uint128 stakeA, uint128 stakeB, uint128 ticketsA, uint128 ticketsB, int256 scoreA, int256 scoreB)',
  'function back(uint256 track, uint256 epoch, uint8 side, uint256 amount, uint256 minTickets)',
  'function claimable(uint256, address) view returns (uint256)',
  'function claim(uint256)',
];

const MASK = (1n << 64n) - 1n;
const SEED_FROM = 30; // seed in the last 30s before the bell…
const SEED_UNTIL = 8; // …but not in the last 8s, so the bet lands in time

function startHouse({ key, rounds, marathon, rpc = 'https://mainnet.base.org', seedUsd = 0.5, dailyCapUsd = 10, everyMs = 5000, log = console.log }) {
  const provider = new ethers.JsonRpcProvider(rpc, 8453, { staticNetwork: true });
  const wallet = new ethers.Wallet(key, provider);
  const usdc = new ethers.Contract(USDC, ERC20, wallet);
  const R = rounds ? new ethers.Contract(rounds, ROUNDS_ABI, wallet) : null;
  const M = marathon ? new ethers.Contract(marathon, MARATHON_ABI, wallet) : null;
  const seed = BigInt(Math.round(seedUsd * 1e6));
  const cap = BigInt(Math.round(dailyCapUsd * 1e6));
  const seeded = new Map(); // key -> {c, id, at}
  let day = '', spent = 0n, busy = false, approved = false;
  log(`[house] ${wallet.address} seeds $${seedUsd} on one-sided fights, up to $${dailyCapUsd}/day`);

  const budget = () => {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== day) { day = d; spent = 0n; }
    return spent + seed <= cap;
  };
  const approveAll = async () => {
    for (const c of [R, M].filter(Boolean)) {
      const a = await usdc.allowance(wallet.address, c.target);
      if (a < cap * 10n) await (await usdc.approve(c.target, cap * 1000n)).wait(1, 30000);
    }
    approved = true;
  };
  const place = async (label, c, args, idKey, id) => {
    if (seeded.has(idKey) || !budget()) return;
    if ((await usdc.balanceOf(wallet.address)) < seed) { log('[house] out of USDC'); return; }
    seeded.set(idKey, { c, id, at: Date.now() });
    try {
      const tx = await c.back(...args, { gasLimit: 400000n });
      spent += seed;
      log(`[house] seeded ${label} with $${Number(seed) / 1e6} tx ${tx.hash}`);
      await tx.wait(1, 30000);
    } catch (e) {
      log('[house] seed failed:', (e && (e.shortMessage || e.message)) || e);
    }
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (!approved) await approveAll();
      const now = Math.floor(Date.now() / 1000);
      if (R) {
        const n = Number(await R.cardCount());
        for (let card = 0; card < n; card++) {
          const s = await R.status(card);
          const left = Number(s.bell) - now;
          if (!s.open || left > SEED_FROM || left < SEED_UNTIL) continue;
          const f = await R.getFight(s.id);
          if (Number(f.round) !== 0) continue;
          const a = BigInt(f.amtA), b = BigInt(f.amtB);
          if ((a === 0n) === (b === 0n)) continue; // nobody, or both sides already
          await place(`fight ${card}:${s.id & MASK}`, R, [card, s.id & MASK, a === 0n ? 0 : 1, seed], 'r' + s.id, s.id);
        }
      }
      if (M) {
        const n = Number(await M.trackCount());
        for (let t = 0; t < n; t++) {
          const tr = await M.getTrack(t);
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
      }
      // collect what the house won or got refunded
      for (const [k, { c, id, at }] of seeded) {
        try {
          const amt = await c.claimable(id, wallet.address);
          if (amt > 0n) {
            await (await c.claim(id, { gasLimit: 200000n })).wait(1, 30000);
            log(`[house] claimed $${Number(amt) / 1e6} from ${k}`);
            seeded.delete(k);
          }
        } catch (e) { /* not settled yet */ }
        if (Date.now() - at > 6 * 3600 * 1000) seeded.delete(k); // lost seeds are never claimable
      }
    } catch (e) {
      log('[house] error:', (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false;
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

module.exports = { startHouse };
