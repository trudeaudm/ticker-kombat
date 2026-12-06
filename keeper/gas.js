// Keeper ETH reserve. Every keeper loop pays gas from the same wallet (KEEPER_PRIVATE_KEY, shared with the house).
// When that wallet runs dry, everything stops at once: rounds go unscored, refunds sit unsent, and card rotation can
// retire a card and then fail to bring its replacement in (Dec 5 2026: it ran out mid-rotation and left one live card).
//
// So the loops are split in two:
//   - essential: round checkpoints, stoppages, refunds/sweeps. They always run while there is any gas at all.
//   - extras: card rotation and house seeding. They pause while the wallet holds less than KEEPER_ETH_RESERVE
//     (default 0.0005 ETH, roughly a thousand checkpoints on Base), so the last of the gas goes to the fights.
//
// One cached balance read (every 30s) is shared by every loop on the wallet. GET /api/keeper/gas shows it.
const { ethers } = require('ethers');

const TTL = 30000;
const guards = new Map(); // wallet address -> guard

function reserveWei(env = process.env) {
  const v = env.KEEPER_ETH_RESERVE;
  if (v !== undefined && v !== '') {
    try { const w = ethers.parseEther(String(v).trim()); if (w >= 0n) return w; } catch (e) { /* bad value: default */ }
  }
  return ethers.parseEther('0.0005');
}

function gasGuard(provider, address, { reserve = reserveWei(), log = console.log } = {}) {
  const k = String(address).toLowerCase();
  if (guards.has(k)) return guards.get(k);
  let bal = null, at = 0, pending = null, low = false;
  const g = {
    reserve,
    /** The wallet's ETH balance in wei (cached), or null if it can't be read. */
    async balance() {
      if (Date.now() - at > TTL) {
        pending ||= provider.getBalance(address).then((b) => { bal = b; at = Date.now(); }).catch(() => { at = Date.now() - TTL + 5000; }).finally(() => { pending = null; });
        await pending;
      }
      return bal;
    },
    /** True when extras (rotation, house seeds) may spend gas. An unreadable balance never blocks them. */
    async extrasOk() {
      const b = await g.balance();
      if (b === null) return true;
      const now = b < reserve;
      if (now !== low) {
        low = now;
        log(now
          ? `[gas] keeper wallet ${address} is down to ${ethers.formatEther(b)} ETH (reserve ${ethers.formatEther(reserve)}): card rotation and house seeds paused, checkpoints and refunds keep going. Top it up with ETH on Base.`
          : `[gas] keeper wallet back to ${ethers.formatEther(b)} ETH: card rotation and house seeds resume`);
      }
      return !now;
    },
    /** Spent gas: read the balance again on the next check. */
    spent() { at = 0; },
    status() {
      return { address, eth: bal === null ? null : ethers.formatEther(bal), reserve: ethers.formatEther(reserve), extrasPaused: bal !== null && bal < reserve, checkedAt: at || null };
    },
  };
  guards.set(k, g);
  return g;
}

function status() { return [...guards.values()].map((g) => g.status()); }

module.exports = { gasGuard, reserveWei, status, _reset: () => guards.clear() };
