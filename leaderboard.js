// Real Top Backers board, built from onchain events on the deployed contracts (no sample data).
// Scans Backed and Claimed logs on Base, incrementally, and ranks wallets by USDC wagered.
const RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
// Every contract players have bet on, live and retired (contracts.js), so old bets stay on the board.
const { allContracts, kindOf } = require('./contracts');
const CONTRACTS = allContracts();
const T_BACKED5 = '0x08361e36193139e0306347cfe6ee9e4701ec41a620b17deac31b488519aa0fcd'; // Backed(uint256,address,uint8,uint256,uint256): rounds, marathon
const T_BACKED4 = '0xb4927522049a4d0c858d4101e3fae8646754eda3c5cb9455905d84ef9c03ea6a'; // Backed(uint256,address,uint8,uint256): arena
const T_CLAIMED = '0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026'; // Claimed(uint256,address,uint256)
// Settled(id, result, ...): result 1 = A won, 2 = B won, 3 = refund. Rounds, arena and marathon each have their own shape.
const T_SETTLED = [
  '0xcf6e67be3c184887fc081d3b000ac881f96e89e6fe97a5d86c58e8bbc2bb9e78', // Settled(uint256,uint8,bool): rounds
  '0x526ebc9d1f1ad0068926c793e222f99011a255f0588f6a5c0b95986367ba8097', // Settled(uint256,uint8,bool,int256): arena
  '0xc5cc82e4eefc362da0aec63a2c0045dfb35a9cbe945db97ac90dc2620f9bf216', // Settled(uint256,uint8,int256,int256): marathon
];
// Base makes a block every 200ms (5 a second) since Nov 5 2026, not every 2 seconds.
const BLOCK_SEC = 0.2;
// How far back the deploy-block search looks: 30 days of 200ms blocks, well before the first contract (Nov 29 2026).
const SEARCH_BLOCKS = 30 * 86400 / BLOCK_SEC;
// eth_getLogs range per call: starts here, doubles while the RPC accepts it (up to MAX_STEP), halves when it refuses.
const START_STEP = 2000, MAX_STEP = 100000;
// "Slow down" / "out of credits" answers and dead connections say nothing about the range: halving on them once shrank every
// later call to 100 blocks (~5,000 Alchemy requests a minute after a restart, Dec 23 2026). They end the scan instead,
// and the next one carries on from the same block with the same range.
const NOT_RANGE = /capacity|rate.?limit|too many requests|throughput|compute units|billing|\b429\b|fetch failed|unauthorized|forbidden/i;
const GROW_AFTER = 20; // calls in a row that worked before a range the RPC once refused is tried again

let id = 0;
async function rpc(method, params) {
  require('./rpcstats').note(RPC, 'leaderboard', method, 1, params);
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (r.status === 429) { await r.text().catch(() => ''); throw new Error('HTTP 429: too many requests'); }
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}

/** First block where any of the contracts has code (binary search over the last 30 days). */
async function deployBlock(latest) {
  let lo = Math.max(0, latest - SEARCH_BLOCKS), hi = latest;
  const has = async (b) => {
    for (const a of CONTRACTS) if ((await rpc('eth_getCode', [a, '0x' + b.toString(16)])) !== '0x') return true;
    return false;
  };
  if (await has(lo)) return lo;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await has(mid)) hi = mid; else lo = mid;
  }
  return hi;
}

// The deploy block search costs a few hundred calls, so its answer is kept in DATA_DIR (it never changes for a given
// contract list) and a restart goes straight to scanning.
const FIRST = require('path').join(process.env.DATA_DIR || require('path').join(__dirname, 'data'), 'leaderboard-start.json');
async function firstBlock(latest) {
  // v2: blocks saved before this fix came from a search that only reached ~25 hours back (it assumed 2-second blocks).
  const fs = require('fs'), key = 'v2:' + CONTRACTS.join(',');
  try { const j = JSON.parse(fs.readFileSync(FIRST, 'utf8')); if (j.key === key && j.block > 0) return j.block; } catch (e) { /* not saved yet */ }
  const block = await deployBlock(latest);
  try { fs.mkdirSync(require('path').dirname(FIRST), { recursive: true }); fs.writeFileSync(FIRST, JSON.stringify({ key, block })); } catch (e) { /* best effort */ }
  return block;
}

const stats = new Map(); // addr -> {wagered, collected, bets}
// Every bet per wallet (rounds, marathon and arena), so the pages can list (and claim) bets this browser never saw.
const betsBy = new Map(); // addr -> Map(contract:id:side -> {c, kind, id, side, amt, at, tx})
const claimedBy = new Map(); // addr -> Map(contract:id -> USDC paid out by Claimed events)
// Every fight's money per side (all wallets) and its result, so the airdrop counts only real fights (David, Dec 13 2026):
// settled with a winner, with bets on both sides. Refunds and one-sided fights earn nothing.
const fights = new Map(); // contract:id -> {a, b, result}
const fightOf = (k) => { let f = fights.get(k); if (!f) fights.set(k, (f = { a: 0, b: 0, result: 0 })); return f; };
let head = { block: 0, t: 0 }; // latest scanned block and its timestamp (to date bets)
let next = 0, exclude = new Set(), updated = 0, busy = false, lastErr = '';
let step = START_STEP, ceil = MAX_STEP, okRun = 0; // ceil: largest range the RPC has not refused lately

async function scan() {
  if (busy) return;
  busy = true;
  try {
    const top = await rpc('eth_getBlockByNumber', ['latest', false]);
    const latest = parseInt(top.number, 16);
    if (!next) next = await firstBlock(latest);
    while (next <= latest) {
      const to = Math.min(latest, next + step - 1);
      let logs;
      try {
        logs = await rpc('eth_getLogs', [{ address: CONTRACTS, fromBlock: '0x' + next.toString(16), toBlock: '0x' + to.toString(16), topics: [[T_BACKED5, T_BACKED4, T_CLAIMED, ...T_SETTLED]] }]);
      } catch (e) {
        okRun = 0;
        if (step > 100 && !NOT_RANGE.test(String(e.message || e))) { step = ceil = Math.max(100, Math.floor(step / 2)); continue; }
        throw e;
      }
      if (++okRun >= GROW_AFTER) { okRun = 0; ceil = Math.min(ceil * 2, MAX_STEP); }
      step = Math.min(step * 2, ceil);
      for (const l of logs) {
        if (T_SETTLED.includes(l.topics[0])) {
          fightOf(l.address.toLowerCase() + ':' + BigInt(l.topics[1]).toString()).result = Number(BigInt('0x' + l.data.slice(2, 66)));
          continue;
        }
        const who = '0x' + l.topics[2].slice(26).toLowerCase();
        const w = l.data.slice(2).match(/.{64}/g) || [];
        const s = stats.get(who) || { wagered: 0, collected: 0, bets: 0 };
        const c = l.address.toLowerCase();
        if (l.topics[0] === T_CLAIMED) {
          const paid = Number(BigInt('0x' + w[0])) / 1e6;
          s.collected += paid;
          const m = claimedBy.get(who) || new Map();
          const k = c + ':' + BigInt(l.topics[1]).toString();
          m.set(k, +((m.get(k) || 0) + paid).toFixed(6));
          claimedBy.set(who, m);
        } else {
          s.wagered += Number(BigInt('0x' + w[1])) / 1e6;
          s.bets += 1;
          const f = fightOf(c + ':' + BigInt(l.topics[1]).toString());
          f[Number(BigInt('0x' + w[0])) ? 'b' : 'a'] += Number(BigInt('0x' + w[1])) / 1e6;
          const kind = kindOf(c);
          if (kind) {
            const id = BigInt(l.topics[1]).toString(), side = Number(BigInt('0x' + w[0]));
            const m = betsBy.get(who) || new Map();
            const k = c + ':' + id + ':' + side;
            const b = m.get(k) || { c, kind, id, side, amt: 0, at: parseInt(l.blockNumber, 16), ts: l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : 0, tx: l.transactionHash };
            b.amt = +(b.amt + Number(BigInt('0x' + w[1])) / 1e6).toFixed(6);
            m.set(k, b);
            betsBy.set(who, m);
          }
        }
        stats.set(who, s);
      }
      next = to + 1;
    }
    head = { block: latest, t: parseInt(top.timestamp, 16) };
    updated = Date.now();
    lastErr = '';
  } catch (e) {
    lastErr = String(e.message || e);
  } finally {
    busy = false;
  }
}

function board(limit = 10) {
  const rows = [...stats.entries()]
    .filter(([a]) => !exclude.has(a))
    .map(([addr, s]) => ({ addr, wagered: +s.wagered.toFixed(2), collected: +s.collected.toFixed(2), bets: s.bets }))
    .sort((a, b) => b.wagered - a.wagered)
    .slice(0, limit);
  return { rows, updated, error: updated ? undefined : lastErr || 'loading' };
}

function startLeaderboard() {
  // Keep the house wallet off the board.
  try {
    if (process.env.HOUSE_PRIVATE_KEY) exclude.add(new (require('ethers').Wallet)(process.env.HOUSE_PRIVATE_KEY).address.toLowerCase());
  } catch (e) { /* ethers not installed locally */ }
  // a scan the RPC cut short (busy, out of credits) carries on 30s later instead of at the next regular one
  let again = null;
  const run = () => scan().then(() => { if (lastErr && !again) again = setTimeout(() => { again = null; run(); }, 30000); });
  run();
  // With the keeper's fight watch running, a bet or a claim on the live Rounds contract triggers a scan a few seconds
  // later (its Backed / Claimed event), and the regular scan, which also covers the other contracts, runs every 5 min.
  const W = process.env.ROUNDS ? require('./keeper/watch').existing(process.env.ROUNDS) : null;
  if (W && W.events()) {
    let t = null;
    W.on((kind, info) => {
      const topic = kind === 'log' && info && info.log && info.log.topics && info.log.topics[0];
      if (topic !== T_BACKED5 && topic !== T_CLAIMED) return;
      if (!t) t = setTimeout(() => { t = null; run(); }, 3000);
    });
  }
  setInterval(run, (W && W.events() ? 5 : 1) * 60 * 1000);
}

/** A wallet's bets, newest first. `t` is the bet's time: the log's block timestamp when the RPC gave one, else estimated
 *  from the block number (200ms blocks). Old pages read kind rounds/marathon only. */
function betsOf(addr, limit = 60) {
  const m = betsBy.get(String(addr || '').toLowerCase());
  const at = (b) => b.ts || (head.t ? Math.round(head.t - (head.block - b.at) * BLOCK_SEC) : 0);
  const bets = m ? [...m.values()].sort((a, b) => b.at - a.at).slice(0, limit).map(({ ts, ...b }) => ({ ...b, t: at({ ts, at: b.at }) })) : [];
  return { bets, updated, error: updated ? undefined : lastErr || 'loading' };
}

/** USDC a wallet was paid per contract:id by Claimed events (its own claims, refunds and sweeps). */
function claimsOf(addr) {
  return claimedBy.get(String(addr || '').toLowerCase()) || new Map();
}

/** True when a fight counts toward the airdrop: settled with a winner and money on both sides. */
const counts = (f) => !!f && (f.result === 1 || f.result === 2) && f.a > 0 && f.b > 0;

/** A wallet's USDC for the airdrop: wagered and paid back, only in fights that count. */
function airdropUsdc(addr) {
  const who = String(addr || '').toLowerCase(), out = { wagered: 0, collected: 0, fights: 0 };
  if (exclude.has(who)) return out;
  const seen = new Set();
  for (const b of (betsBy.get(who) || new Map()).values()) {
    const k = b.c + ':' + b.id;
    if (!counts(fights.get(k))) continue;
    out.wagered += b.amt;
    if (!seen.has(k)) { seen.add(k); out.fights++; }
  }
  for (const [k, paid] of claimsOf(who)) if (counts(fights.get(k))) out.collected += paid;
  out.wagered = +out.wagered.toFixed(6); out.collected = +out.collected.toFixed(6);
  return out;
}

function statsMap() { return new Map([...stats].filter(([a]) => !exclude.has(a))); }

module.exports = { startLeaderboard, board, betsOf, claimsOf, stats: statsMap, airdropUsdc, scan };
