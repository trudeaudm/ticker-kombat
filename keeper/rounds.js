// Always-on keeper for KombatRounds. Every few seconds it asks the contract which rounds are
// due (`dueRounds()`) and, if any, advances them all in one `checkpoint(ids)` transaction.
// Minutes with no bets cost nothing. Runs inside server.js when ROUNDS and KEEPER_PRIVATE_KEY are set.
const { ethers } = require('ethers');

const ABI = [
  'function dueRounds() view returns (uint256[])',
  'function checkpoint(uint256[] ids)',
];

function startKeeper({ rounds, key, rpc = 'https://mainnet.base.org', everyMs = 4000, log = console.log }) {
  const provider = new ethers.JsonRpcProvider(rpc, 8453, { staticNetwork: true });
  const wallet = new ethers.Wallet(key, provider);
  const c = new ethers.Contract(rounds, ABI, wallet);
  let busy = false, fails = 0;
  log(`[keeper] ${wallet.address} watching rounds at ${rounds}`);
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const due = await c.dueRounds();
      if (due.length) {
        const ids = [...due];
        const tx = await c.checkpoint(ids, { gasLimit: 120000n + 90000n * BigInt(ids.length) });
        log(`[keeper] checkpoint ${ids.map(String).join(',')} tx ${tx.hash}`);
        await tx.wait(1, 30000);
      }
      fails = 0;
    } catch (e) {
      fails++;
      if (fails <= 3 || fails % 50 === 0) log('[keeper] error:', (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false;
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

module.exports = { startKeeper };
