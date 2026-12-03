// node --test test/  — the swap feed over a websocket: live delivery, long polling, dedupe against getLogs,
// reconnect + backfill after a drop, and the safety poll catching a trade the socket missed (local mocks, no network).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { WebSocketServer } = require('ws');

const POOL = '0x00000000000000000000000000000000000000aa';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const T_SWAP3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const hex = (n) => '0x' + n.toString(16);
const w = (v) => (BigInt.asUintN(256, BigInt(v))).toString(16).padStart(64, '0');
const Q96 = 2n ** 96n;
function swapLog(block, idx, price) { // a v3 Swap: stock is token0, someone bought 1 stock for `price` USDC
  const sqrt = BigInt(Math.round(Math.sqrt(price) * 2 ** 48)) * 2n ** 48n;
  return { address: POOL, topics: [T_SWAP3, '0x' + w(1), '0x' + w(2)], blockNumber: hex(block), logIndex: hex(idx), transactionHash: '0x' + w(block * 1000 + idx),
    data: '0x' + w(-1n) + w(BigInt(Math.round(price * 1e6))) + w(sqrt) + w(10n ** 18n) + w(100), blockTimestamp: hex(1_800_000_000 + Math.floor(block / 5)) };
}

let head = 1000;
const chain = []; // every log, for getLogs
const tick = setInterval(() => { head++; }, 200).unref(); // a 200ms chain
const rpc = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b);
    let result = null;
    if (j.method === 'eth_blockNumber') result = hex(head);
    else if (j.method === 'eth_getBlockByNumber') { const n = parseInt(j.params[0], 16); result = { number: j.params[0], timestamp: hex(1_800_000_000 + Math.floor(n / 5)) }; }
    else if (j.method === 'eth_getLogs') {
      const f = j.params[0], lo = parseInt(f.fromBlock, 16), hi = parseInt(f.toBlock, 16);
      result = chain.filter((l) => { const n = parseInt(l.blockNumber, 16); return n >= lo && n <= hi && [].concat(f.address).includes(l.address); });
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }));
  });
});
const wss = new WebSocketServer({ port: 0 });
const socks = new Set();
let subN = 0, subs = 0;
wss.on('connection', (s) => {
  socks.add(s); s.on('close', () => socks.delete(s));
  s.on('message', (m) => {
    const j = JSON.parse(String(m));
    let result = true;
    if (j.method === 'eth_subscribe') { result = hex(++subN); subs++; s.sub = result; }
    if (j.method === 'eth_blockNumber') result = hex(head);
    s.send(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }));
  });
});
const send = (l) => { chain.push(l); for (const s of socks) if (s.sub) s.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: s.sub, result: l } })); };
const until = async (f, ms = 8000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 50)); } };

let S;
test.before(async () => {
  await new Promise((r) => rpc.listen(0, '127.0.0.1', r));
  process.env.BASE_RPC = `http://127.0.0.1:${rpc.address().port}`;
  process.env.BASE_WSS = `ws://127.0.0.1:${wss.address().port}`;
  process.env.SWAPS_SAFETY_MS = '5000';
  S = require('../swaps');
  S._test.pools.set(POOL, { seen: Date.now(), ready: true, kind: 'v3', stock0: true, quote: USDC, p: 100, sym: 'TST', events: [], times: [], keys: new Set(), keyQ: [], by: {} });
});
test.after(() => { S._test.stop(); clearInterval(tick); wss.close(); rpc.close(); });

test('trades arrive over the websocket and wake a long poll; getLogs never doubles them', async () => {
  let r = S.swaps([POOL], '');
  await until(() => S._test.wsLive());
  assert.strictEqual(S.status().mode.startsWith('websocket'), true);
  r = S.swaps([POOL], '');
  const cur = r.cursor;
  const t0 = Date.now();
  setTimeout(() => send(swapLog(head, 0, 101)), 300);
  await S.wait([POOL], cur, 5000);
  assert.ok(Date.now() - t0 < 1500, 'long poll answered on the trade');
  r = S.swaps([POOL], cur);
  assert.strictEqual(r.events.length, 1);
  assert.strictEqual(r.events[0].buy, true);
  assert.ok(Math.abs(r.events[0].p - 101) < 0.01);
  assert.ok(Math.abs(r.events[0].usd - 101) < 0.01);
  assert.strictEqual(r.live, 'websocket');
  // the backfill / safety poll re-reads the same block: still one trade
  await S._test.ingest([swapLog(parseInt(r.events[0].k), 0, 101)]);
  assert.strictEqual(S.swaps([POOL], cur).events.length, 1);
  // an old log read late never rolls the price back
  await S._test.ingest([swapLog(900, 0, 50)]);
  assert.ok(Math.abs(S.swaps([POOL], '').pools[POOL].p - 101) < 0.01);
});

test('a dropped socket falls back to polling, reconnects, resubscribes and backfills', async () => {
  const cur = S.swaps([POOL], '').cursor, before = subs;
  for (const s of socks) s.terminate();
  await until(() => !S._test.wsLive());
  chain.push(swapLog(head - 2, 3, 102)); // lands while the socket is down: only getLogs can see it
  await until(() => S.swaps([POOL], cur).events.length === 1);
  await until(() => S._test.wsLive() && subs > before);
  assert.strictEqual(S.status().websocket.drops >= 1, true);
  send(swapLog(head, 1, 103));
  await until(() => S.swaps([POOL], cur).events.length === 2);
  assert.deepStrictEqual(S.swaps([POOL], cur).events.map((e) => Math.round(e.p)), [102, 103]);
});

test('the safety poll catches a trade the socket missed and restarts it', async () => {
  await until(() => S._test.wsLive());
  const cur = S.swaps([POOL], '').cursor, drops = S.status().websocket.drops;
  await until(() => S.status().lastPollAgoS >= 1, 7000);
  await until(() => S.status().lastPollAgoS === 0, 7000); // a safety poll just ran
  chain.push(swapLog(head - 6, 0, 104)); // never pushed over the socket; 6s+ old by the next safety poll
  await until(() => S.swaps([POOL], cur).events.length === 1, 9000);
  await until(() => S.status().websocket.missedTrades >= 1 && S.status().websocket.drops > drops);
  await until(() => S._test.wsLive());
});

test('a cursor from before a server restart still gets new trades', async () => {
  const r = S.swaps([POOL], '999999');
  assert.ok(r.events.length >= 1);
});
