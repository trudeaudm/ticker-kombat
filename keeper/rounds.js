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
  let busy = false, fails = 0, quietUntil = 0;
  log(`[keeper] ${wallet.address} watching rounds at ${rounds}`);
  const tick = async () => {
    if (busy || Date.now() < quietUntil) return;
    busy = true;
    try {
      const due = await c.dueRounds();
      if (due.length) {
        const ids = [...due];
        // Size the gas from a simulation: a round-ending checkpoint (score, settle, open the next window) costs
        // far more than a plain snapshot, and a fixed limit ran out of gas and reverted.
        const est = await c.checkpoint.estimateGas(ids);
        const tx = await c.checkpoint(ids, { gasLimit: (est * 3n) / 2n + 50000n });
        log(`[keeper] checkpoint ${ids.map(String).join(',')} tx ${tx.hash}`);
        await tx.wait(1, 30000);
        // A load-balanced RPC can answer the next dueRounds() from a node that hasn't seen this block yet,
        // which used to send a duplicate (no-op) checkpoint. Give the nodes a moment to catch up.
        quietUntil = Date.now() + 6000;
      }
      fails = 0;
    } catch (e) {
      fails++;
      // Never go quiet on a failing checkpoint: a run of silent reverts once let a fight run out its grace and void.
      if (fails <= 3 || fails % 10 === 0) log(`[keeper] error (${fails} in a row):`, (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false;
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

module.exports = { startKeeper };
