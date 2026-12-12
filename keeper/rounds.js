// Always-on keeper for KombatRounds. Every few seconds it asks the contract which rounds are
// due (`dueRounds()`) and, if any, advances them all in one `checkpoint(ids)` transaction.
// Minutes with no bets cost nothing. Runs inside server.js when ROUNDS and KEEPER_PRIVATE_KEY are set.
const { ethers } = require('ethers');
const { attribute } = require('./builder');
const SD = require('./shutdown'); // graceful shutdown: no new pass once SIGTERM arrives

const { checkStoppages, supportsKnockdowns, ABI: STOP_ABI } = require('./stoppage');
const { cardBook } = require('./cards');
const { fightBoard } = require('./board');

const ABI = [
  'function dueRounds() view returns (uint256[])',
  'function checkpoint(uint256[] ids)',
  ...STOP_ABI,
];

// Early stoppages (keeper/stoppage.js): on a contract that scores knockdowns, every pass with nothing due also
// checks the staked main-card fights in a scoring minute and ends any that already hold a TKO or one-hit KO.
// STOPPAGE=off disables it. Passes run every 2s then, so a stoppage lands within a few seconds.
// who: the name its RPC requests are counted under (rpcstats.js). drain: an earlier contract still being drained after a
// redeploy (paused, no new wagers): it only needs its due rounds checkpointed, so no stoppage checks and no 2s passes.
function startKeeper({ rounds, key, rpc = 'https://mainnet.base.org', everyMs = 4000, log = console.log, drain = false, who = drain ? 'keeper (drain)' : 'keeper',
  stoppage = !drain && process.env.STOPPAGE !== 'off' }) {
  const provider = require('../rpcstats').provider(rpc, who);
  const wallet = attribute(new ethers.Wallet(key, provider), { log }); // Base builder code on every tx (keeper/builder.js)
  const c = new ethers.Contract(rounds, ABI, wallet);
  let busy = false, fails = 0, quietUntil = 0, kd = false;
  const tried = new Map();
  const book = cardBook(rounds, provider);
  // the live contract's passes read dueRounds, the chain time and every card's status in one shared call (keeper/board.js)
  const board = drain ? null : fightBoard(rounds, provider, { book });
  log(`[keeper] ${wallet.address} watching rounds at ${rounds}`);
  const tick = async () => {
    if (busy || SD.stopping || Date.now() < quietUntil) return;
    busy = true; SD.hold(1);
    try {
      let due = null;
      if (board) { try { due = (await board.read({ maxAgeMs: 500 })).due; } catch (e) { due = null; } }
      if (!due) due = await c.dueRounds();
      if (due.length) {
        const ids = [...due];
        // Size the gas from a simulation: a round-ending checkpoint (score, settle, open the next window) costs
        // far more than a plain snapshot, and a fixed limit ran out of gas and reverted.
        const est = await c.checkpoint.estimateGas(ids);
        const tx = await c.checkpoint(ids, { gasLimit: (est * 3n) / 2n + 50000n });
        log(`[keeper] checkpoint ${ids.map(String).join(',')} tx ${tx.hash}`);
        await tx.wait(1, 30000);
        if (board) board.invalidate();
        // A load-balanced RPC can answer the next dueRounds() from a node that hasn't seen this block yet,
        // which used to send a duplicate (no-op) checkpoint. Give the nodes a moment to catch up.
        quietUntil = Date.now() + 6000;
      } else if (kd) {
        if (await checkStoppages({ contract: c, provider, book, state: tried, log, board })) { quietUntil = Date.now() + 3000; if (board) board.invalidate(); }
      }
      fails = 0;
    } catch (e) {
      fails++;
      // Never go quiet on a failing checkpoint: a run of silent reverts once let a fight run out its grace and void.
      if (fails <= 3 || fails % 10 === 0) log(`[keeper] error (${fails} in a row):`, (e && (e.shortMessage || e.message)) || e);
    } finally {
      busy = false; SD.hold(-1);
    }
  };
  // A stoppage the arena's check already saw (keeper/stoppage.js nudge): send it right away when the keeper is idle,
  // else on the next pass. One try per fight and second.
  const nudged = new Set();
  require('./stoppage').onStoppage(rounds, async (id, sec) => {
    const k = `${id}:${sec}`;
    if (!kd || nudged.has(k) || SD.stopping) return;
    nudged.add(k);
    if (nudged.size > 200) nudged.delete(nudged.values().next().value);
    for (let n = 0; busy && n < 20; n++) await new Promise((r) => setTimeout(r, 250));
    if (busy) return; // the pass in flight will find it
    busy = true; SD.hold(1);
    try {
      const f = (board && await board.fight(id, { maxAgeMs: 1000 })) || await c.getFight(id);
      if (Number(f.result) !== 0) return;
      await c.stoppage.staticCall(id, sec);
      const est = await c.stoppage.estimateGas(id, sec);
      const tx = await c.stoppage(id, sec, { gasLimit: (est * 3n) / 2n + 50000n });
      log(`[keeper] stoppage ${id} at second ${sec} (arena check) tx ${tx.hash}`);
      await tx.wait(1, 30000);
      if (board) board.invalidate();
      quietUntil = Date.now() + 3000;
    } catch (e) {
      /* already stopped, or the next pass sends it */
    } finally {
      busy = false; SD.hold(-1);
    }
  });
  tick();
  let timer = setInterval(tick, everyMs);
  if (stoppage) {
    supportsKnockdowns(rounds, provider).then((on) => {
      if (!on) return;
      kd = true;
      log('[keeper] knockdowns on: checking for early stoppages');
      require('./stoppage').supportsMidRoundKo(rounds, provider).then((lk) => {
        if (lk) log('[keeper] mid-round KOs on: a round ends the second its lead reaches the KO');
      }, () => {});
      if (everyMs > 2000) { clearInterval(timer); timer = setInterval(tick, 2000); }
    });
  }
  return { stop: () => clearInterval(timer) };
}

module.exports = { startKeeper };
