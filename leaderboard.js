// Real Top Backers board, built from onchain events on the deployed contracts (no sample data).
// Scans Backed and Claimed logs on Base, incrementally, and ranks wallets by USDC wagered.
const RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
// The first rounds/marathon contracts stay on the board after the auto-payout redeploy.
const CONTRACTS = [...new Set([
  process.env.ROUNDS,
  process.env.MARATHON,
  process.env.ARENA || '0x938bc45ef6c0ad5b50a72b6c8528da0b6bcfcb3e',
  '0x06ffab216e0245d12665a8b7a32c706057c92a41',
  '0x237dbd608d1647311e869244cbeb5d7f90cce53e',
  '0x4a19b861cd2f99fc9662d8154340bb337ef588ed',
  '0xa6f810a42b577e76ffb2f0e9542c2223b18232b7',
].filter(Boolean).map((a) => a.toLowerCase()))];
const T_BACKED5 = '0x08361e36193139e0306347cfe6ee9e4701ec41a620b17deac31b488519aa0fcd'; // Backed(uint256,address,uint8,uint256,uint256): rounds, marathon
const T_BACKED4 = '0xb4927522049a4d0c858d4101e3fae8646754eda3c5cb9455905d84ef9c03ea6a'; // Backed(uint256,address,uint8,uint256): arena
const T_CLAIMED = '0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026'; // Claimed(uint256,address,uint256)

let id = 0;
async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}

/** First block where any of the contracts has code (binary search over the last ~10 days). */
async function deployBlock(latest) {
  let lo = Math.max(0, latest - 450000), hi = latest;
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

const stats = new Map(); // addr -> {wagered, collected, bets}
// Every rounds/marathon bet per wallet, so the pages can list (and claim) bets this browser never saw.
const ROUNDS_SET = new Set([process.env.ROUNDS, '0x4a19b861cd2f99fc9662d8154340bb337ef588ed', '0x06ffab216e0245d12665a8b7a32c706057c92a41'].filter(Boolean).map((a) => a.toLowerCase()));
const MARATHON_SET = new Set([process.env.MARATHON, '0xa6f810a42b577e76ffb2f0e9542c2223b18232b7', '0x237dbd608d1647311e869244cbeb5d7f90cce53e'].filter(Boolean).map((a) => a.toLowerCase()));
const betsBy = new Map(); // addr -> Map(contract:id:side -> {c, kind, id, side, amt})
let next = 0, exclude = new Set(), updated = 0, busy = false, lastErr = '';

async function scan() {
  if (busy) return;
  busy = true;
  try {
    const latest = parseInt(await rpc('eth_blockNumber', []), 16);
    if (!next) next = await deployBlock(latest);
    let step = 2000;
    while (next <= latest) {
      const to = Math.min(latest, next + step - 1);
      let logs;
      try {
        logs = await rpc('eth_getLogs', [{ address: CONTRACTS, fromBlock: '0x' + next.toString(16), toBlock: '0x' + to.toString(16), topics: [[T_BACKED5, T_BACKED4, T_CLAIMED]] }]);
      } catch (e) {
        if (step > 100) { step = Math.floor(step / 2); continue; }
        throw e;
      }
      for (const l of logs) {
        const who = '0x' + l.topics[2].slice(26).toLowerCase();
        const w = l.data.slice(2).match(/.{64}/g) || [];
        const s = stats.get(who) || { wagered: 0, collected: 0, bets: 0 };
        if (l.topics[0] === T_CLAIMED) s.collected += Number(BigInt('0x' + w[0])) / 1e6;
        else {
          s.wagered += Number(BigInt('0x' + w[1])) / 1e6;
          s.bets += 1;
          const c = l.address.toLowerCase();
          const kind = ROUNDS_SET.has(c) ? 'rounds' : MARATHON_SET.has(c) ? 'marathon' : '';
          if (kind && l.topics[0] === T_BACKED5) {
            const id = BigInt(l.topics[1]).toString(), side = Number(BigInt('0x' + w[0]));
            const m = betsBy.get(who) || new Map();
            const k = c + ':' + id + ':' + side;
            const b = m.get(k) || { c, kind, id, side, amt: 0, at: parseInt(l.blockNumber, 16) };
            b.amt = +(b.amt + Number(BigInt('0x' + w[1])) / 1e6).toFixed(6);
            m.set(k, b);
            betsBy.set(who, m);
          }
        }
        stats.set(who, s);
      }
      next = to + 1;
    }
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
  scan();
  setInterval(scan, 60 * 1000);
}

/** A wallet's rounds/marathon bets, newest first. */
function betsOf(addr) {
  const m = betsBy.get(String(addr || '').toLowerCase());
  return { bets: m ? [...m.values()].sort((a, b) => b.at - a.at).slice(0, 60) : [], updated, error: updated ? undefined : lastErr || 'loading' };
}

function statsMap() { return new Map([...stats].filter(([a]) => !exclude.has(a))); }

module.exports = { startLeaderboard, board, betsOf, stats: statsMap };
