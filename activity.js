// Activity floors: how busy a stock's one scoring pool must be to fight, in trades (DexScreener txns on that pool).
// A stock fights with MIN_TX1H trades in the last hour, or with only MIN_TX1H_LOW if the last 5 minutes alone had
// MIN_TX5M (it is busy right now). A main card (best of three) needs MAIN_TX1H, or MAIN_TX1H_LOW with MAIN_TX5M in
// the last 5 minutes. David's numbers (Dec 6 2026): 150 / 100 + 25, and 360 / 250 + 30.
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(+v) ? Math.max(0, +v) : d);

function activityConfig(env = process.env) {
  return {
    minTx1h: num(env.MIN_TX1H, 150), minTx1hLow: num(env.MIN_TX1H_LOW, 100), minTx5m: num(env.MIN_TX5M, 25),
    mainTx1h: num(env.MAIN_TX1H, 360), mainTx1hLow: num(env.MAIN_TX1H_LOW, 250), mainTx5m: num(env.MAIN_TX5M, 30),
  };
}
// tx1h / tx5: trades on the pool in the last hour / 5 minutes
const fightable = (cfg, tx1h, tx5) => tx1h >= cfg.minTx1h || (tx1h >= cfg.minTx1hLow && tx5 >= cfg.minTx5m);
const mainBusy = (cfg, tx1h, tx5) => tx1h >= cfg.mainTx1h || (tx1h >= cfg.mainTx1hLow && tx5 >= cfg.mainTx5m);
const rule = (cfg) => `fight: ${cfg.minTx1h} trades/h, or ${cfg.minTx1hLow}/h with ${cfg.minTx5m} in the last 5 min; main: ${cfg.mainTx1h}/h, or ${cfg.mainTx1hLow}/h with ${cfg.mainTx5m} in the last 5 min`;

module.exports = { activityConfig, fightable, mainBusy, rule };
