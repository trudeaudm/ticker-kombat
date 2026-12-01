// Always-on keeper for KombatMarathon. Every few seconds it asks the contract which races are due
// (`dueRaces()`): start bells, start/finish price windows, and a fresh odds mark every 2 minutes
// while betting is open. It advances them all in one `checkpoint(ids)` transaction.
// Runs inside server.js when MARATHON and KEEPER_PRIVATE_KEY are set.
const { ethers } = require('ethers');

const ABI = [
  'function dueRaces() view returns (uint256[])',
  'function checkpoint(uint256[] ids)',
];

function startMarathonKeeper({ marathon, key, rpc = 'https://mainnet.base.org', everyMs = 5000, log = console.log }) {
  const provider = new ethers.JsonRpcProvider(rpc, 8453, { staticNetwork: true });
  const wallet = new ethers.Wallet(key, provider);
  const c = new ethers.Contract(marathon, ABI, wallet);
  let busy = false, fails = 0;
  log(`[marathon] ${wallet.address} watching races at ${marathon}`);
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const due = await c.dueRaces();
      if (due.length) {
        const ids = [...due];
        const est = await c.checkpoint.estimateGas(ids); // sized from a simulation; a fixed limit can run out
        const tx = await c.checkpoint(ids, { gasLimit: (est * 3n) / 2n + 50000n });
        log(`[marathon] checkpoint ${ids.map((x) => `${x >> 64n}:${x & ((1n << 64n) - 1n)}`).join(',')} tx ${tx.hash}`);
        await tx.wait(1, 30000);
      }
      fails = 0;
    } catch (e) {
      fails++;
      if (fails <= 3 || fails % 10 === 0) log(`[marathon] error (${fails} in a row):`, (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false;
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

module.exports = { startMarathonKeeper };
