// Always-on keeper for KombatMarathon. Every few seconds it asks the contract which races are due
// (`dueRaces()`): start bells, start/finish price windows, and a fresh odds mark every 2 minutes
// while betting is open. It advances them all in one `checkpoint(ids)` transaction.
// Runs inside server.js when MARATHON and KEEPER_PRIVATE_KEY are set.
// While Marathon is hidden on the site (MARATHON_VISIBLE unset), it only advances races that hold stakes, so an
// empty race's odds marks every 2 minutes don't cost gas.
const { ethers } = require('ethers');
const { attribute } = require('./builder');
const SD = require('./shutdown'); // graceful shutdown: no new pass once SIGTERM arrives

const ABI = [
  'function dueRaces() view returns (uint256[])',
  'function checkpoint(uint256[] ids)',
  'function races(uint256) view returns (uint64 start, uint64 end, uint64 close, uint64 sigma, uint8 stage, uint8 result, uint128 stakeA, uint128 stakeB, uint128 ticketsA, uint128 ticketsB, int256 scoreA, int256 scoreB)',
];

function startMarathonKeeper({ marathon, key, rpc = 'https://mainnet.base.org', everyMs, onlyStaked = false, log = console.log }) {
  // hidden on the site, nobody is shown a race to bet on: asking every 15s (not 5s) is plenty for the odd staked one
  everyMs ||= +process.env.MARATHON_EVERY_MS || (onlyStaked ? 15000 : 5000);
  const provider = require('../rpcstats').provider(rpc, 'marathon');
  const wallet = attribute(new ethers.Wallet(key, provider), { log }); // Base builder code on every tx (keeper/builder.js)
  const c = new ethers.Contract(marathon, ABI, wallet);
  let busy = false, fails = 0;
  log(`[marathon] ${wallet.address} watching races at ${marathon}${onlyStaked ? ' (hidden on the site: only races with stakes are advanced)' : ''}`);
  const tick = async () => {
    if (busy || SD.stopping) return;
    busy = true; SD.hold(1);
    try {
      let ids = [...(await c.dueRaces())];
      if (onlyStaked && ids.length) {
        const r = await Promise.all(ids.map((id) => c.races(id)));
        ids = ids.filter((id, i) => r[i].stakeA + r[i].stakeB > 0n);
      }
      if (ids.length) {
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
      busy = false; SD.hold(-1);
    }
  };
  tick();
  return setInterval(tick, everyMs);
}

module.exports = { startMarathonKeeper };
