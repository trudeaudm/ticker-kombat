// Auto-payouts. Players still collect their own winnings (that's the fun part), but the keeper:
//   - sends refunds straight back to the player's wallet as soon as a fight or race is refunded, and
//   - sweeps winnings still unclaimed SWEEP_DELAY (24h) after settlement into the player's wallet.
// It uses the contracts' permissionless `claimForMany(ids, players)`, which can only ever pay each
// player their own money, skips anything not yet payable, and skips a failed transfer instead of
// reverting, so one bad entry never holds up the batch.
//
// Who bet is learned from Backed logs. Progress (last scanned block + open bets) is saved in
// DATA_DIR/payouts.json so a restart doesn't rescan. Runs inside server.js when
// KEEPER_PRIVATE_KEY and ROUNDS and/or MARATHON are set. PAYOUTS=off disables it. ROUNDS_DRAIN (comma-separated)
// lists earlier Rounds contracts to keep paying out after a redeploy, until their last bets are settled and paid.
// Contracts deployed before claimForMany existed are detected and skipped.
//
// Logs: "[payouts] sent N refunds/winnings …" when it pays, "[payouts] … error" when something fails.
// Status: GET /api/payouts/status.
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { attribute } = require('./builder');
const SD = require('./shutdown'); // graceful shutdown: no new pass once SIGTERM arrives

const ABI = [
  'function resultOf(uint256) view returns (uint8)',
  'function claimable(uint256, address) view returns (uint256)',
  'function sweepable(uint256, address) view returns (uint256)',
  'function settledAt(uint256) view returns (uint64)',
  'function SWEEP_DELAY() view returns (uint256)',
  'function claimForMany(uint256[] ids, address[] whos) returns (uint256)',
];
const T_BACKED = ethers.id('Backed(uint256,address,uint8,uint256,uint256)');
const LOG_RPCS = [...new Set([process.env.BASE_RPC, 'https://mainnet.base.org', 'https://base-rpc.publicnode.com',
  'https://base.llamarpc.com', 'https://base.drpc.org', 'https://1rpc.io/base'].filter(Boolean))];
const BATCH = 25;
const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DIR, 'payouts.json');

const state = { started: 0, contracts: {}, sent: 0, sentUsd: 0, lastTx: '', lastErr: '' };

let rid = 0;
async function rawRpc(method, params) {
  let last;
  for (const url of LOG_RPCS) {
    try {
      require('../rpcstats').note(url, 'payouts', method, 1, params);
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }), signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message || 'rpc error');
      return j.result;
    } catch (e) { last = e; }
  }
  throw last || new Error('no RPC');
}

/** First block where `addr` has code (binary search over the last 30 days of Base's 200ms blocks). */
async function deployBlock(addr, latest) {
  let lo = Math.max(0, latest - 30 * 86400 * 5), hi = latest;
  const has = async (b) => (await rawRpc('eth_getCode', [addr, '0x' + b.toString(16)])) !== '0x';
  if (await has(lo)) return lo;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await has(mid)) hi = mid; else lo = mid;
  }
  return hi;
}

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return {}; }
}
function save(saved) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(saved)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { /* best effort */ }
}

function startPayouts({ key, rounds, marathon, drain = [], rpc = 'https://mainnet.base.org', everyMs, log = console.log }) {
  // a refund is sent the moment its fight settles (the keeper's fight watch passes on the Settled event), so the regular
  // pass, which only finds new bets and the 24h sweeps, can be slow; without the watch it stays at 20s
  const W = rounds ? require('./watch').existing(rounds) : null;
  everyMs ||= +process.env.PAYOUTS_EVERY_MS || (W ? 60000 : 20000);
  const provider = require('../rpcstats').provider(rpc, 'payouts');
  const wallet = attribute(new ethers.Wallet(key, provider), { log }); // Base builder code on every tx (keeper/builder.js)
  const me = wallet.address.toLowerCase();
  const saved = load();
  // drain: earlier Rounds contracts (paused) whose open bets still need refunds and sweeps after a redeploy
  const books = [['rounds', rounds], ['marathon', marathon], ...drain.map((d) => [`rounds-old ${d.slice(0, 8)}`, d])].filter(([, a]) => a).map(([name, addr]) => {
    addr = addr.toLowerCase();
    const s = saved[addr] || {};
    // pending: "id:who" -> { id, who, wait } (wait = unix time before which winnings can't be swept)
    return { name, addr, c: new ethers.Contract(addr, ABI, wallet), ok: null, delay: 86400, next: s.next || 0, pending: new Map(Object.entries(s.pending || {})) };
  });
  const errs = new Map();
  const oops = (where, e) => {
    const n = (errs.get(where) || 0) + 1;
    errs.set(where, n);
    state.lastErr = `${where}: ${(e && (e.shortMessage || e.message)) || e}`;
    if (n <= 5 || n % 100 === 0) log(`[payouts] ${where} error (${n}):`, (e && (e.shortMessage || e.message)) || e);
  };
  const persist = () => {
    for (const b of books) saved[b.addr] = { next: b.next, pending: Object.fromEntries(b.pending) };
    save(saved);
  };
  state.started = Date.now();
  log(`[payouts] ${wallet.address} sends refunds right away and winnings unclaimed after 24h, for ${books.map((b) => b.name).join(' + ')}`);

  // New Backed logs on every contract at once: one eth_getLogs for all of them (was one per contract per pass).
  // Each contract keeps its own scanned-to block; a log below it was already taken.
  const scan = async (list, latest) => {
    for (const b of list) if (!b.next) b.next = Number(process.env.PAYOUT_FROM_BLOCK) || (await deployBlock(b.addr, latest));
    let from = Math.min(...list.map((b) => b.next)), step = 2000;
    const byAddr = new Map(list.map((b) => [b.addr, b]));
    while (from <= latest) {
      const to = Math.min(latest, from + step - 1);
      const addrs = list.filter((b) => b.next <= to).map((b) => b.addr);
      let logs;
      try {
        logs = await rawRpc('eth_getLogs', [{ address: addrs, fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), topics: [T_BACKED] }]);
      } catch (e) {
        if (step > 10) { step = Math.floor(step / 4); continue; }
        throw e;
      }
      for (const l of logs) {
        const b = byAddr.get(String(l.address).toLowerCase());
        if (!b || parseInt(l.blockNumber, 16) < b.next) continue;
        const id = BigInt(l.topics[1]).toString();
        const who = '0x' + l.topics[2].slice(26).toLowerCase();
        if (who === me) continue; // the house collects its own
        const k = id + ':' + who;
        if (!b.pending.has(k)) b.pending.set(k, { id, who, wait: 0 });
      }
      for (const b of list) if (b.next <= to) b.next = to + 1;
      from = to + 1;
    }
  };

  const settle = async (b) => {
    const now = Math.floor(Date.now() / 1000);
    const results = new Map();
    const pay = [];
    for (const [k, p] of b.pending) {
      if (p.wait > now) continue;
      try {
        if (!results.has(p.id)) results.set(p.id, Number(await b.c.resultOf(p.id)));
        if (results.get(p.id) === 0) continue; // still running
        const amt = await b.c.sweepable(p.id, p.who);
        if (amt > 0n) { pay.push({ k, ...p, amt, refund: results.get(p.id) === 3 }); continue; }
        if ((await b.c.claimable(p.id, p.who)) === 0n) { b.pending.delete(k); continue; } // lost, or already collected
        p.wait = Number(await b.c.settledAt(p.id)) + b.delay; // a win the player can still collect themselves
      } catch (e) { oops(b.name + ' read', e); }
    }
    for (let i = 0; i < pay.length; i += BATCH) {
      const part = pay.slice(i, i + BATCH);
      try {
        const tx = await b.c.claimForMany(part.map((p) => p.id), part.map((p) => p.who), { gasLimit: 100000n + 70000n * BigInt(part.length) });
        const refunds = part.filter((p) => p.refund).length;
        const usd = part.reduce((a, p) => a + Number(p.amt) / 1e6, 0);
        log(`[payouts] ${b.name}: sending ${refunds} refund(s) and ${part.length - refunds} unclaimed win(s), $${usd.toFixed(2)} total, tx ${tx.hash}`);
        state.lastTx = tx.hash;
        const rc = await tx.wait(1, 60000);
        if (rc && rc.status === 1) {
          state.sent += part.length;
          state.sentUsd += usd;
        }
      } catch (e) { oops(b.name + ' send', e); }
      // Whatever went through is no longer claimable and is dropped on the next pass; anything else is retried.
    }
  };

  let busy = false;
  const tick = async () => {
    if (busy || SD.stopping) return;
    busy = true; SD.hold(1);
    try {
      const latest = parseInt(await rawRpc('eth_blockNumber', []), 16);
      for (const b of books) {
        if (b.ok === null) {
          try {
            await b.c.sweepable(0, ethers.ZeroAddress);
            b.delay = Number(await b.c.SWEEP_DELAY());
            b.ok = true;
          } catch (e) {
            b.ok = false;
            log(`[payouts] ${b.name} at ${b.addr} has no claimForMany (deployed before auto-payouts); players claim there themselves`);
          }
        }
      }
      const ok = books.filter((b) => b.ok);
      if (ok.length) { try { await scan(ok, latest); } catch (e) { oops('scan', e); } }
      for (const b of ok) await settle(b);
      for (const b of books) {
        state.contracts[b.name] = { address: b.addr, enabled: b.ok, scannedTo: b.next - 1, watching: b.pending.size };
      }
      persist();
    } catch (e) {
      oops('tick', e);
    } finally {
      busy = false; SD.hold(-1);
    }
  };
  tick();
  if (W) W.on((kind) => { if (kind === 'settled') setTimeout(() => { if (busy) setTimeout(tick, 5000); else tick(); }, 3000); });
  return setInterval(tick, everyMs);
}

function status() {
  return state;
}

module.exports = { startPayouts, status };
