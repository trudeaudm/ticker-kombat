// One shared, cheap view of the KombatRounds cards for every loop on the server (fight recorder, house seed,
// card rotation, the site's card stock list).
//
// Every card ever created stays on the contract after it is retired, so a loop that read each card one by one
// paid for every retired card forever, and the bill grew with each new matchup. A card's pools, tickers, best-of
// and bridges never change after it is added; only its live flag does. So this reads the static parts of each
// card once, and refreshes the live flags of all cards with a single Multicall3 eth_call at most every TTL.
//
// A retired card can't hold a staked, unsettled fight (the contract refuses to retire one unless the owner does),
// and whatever still matters after retirement is tracked by fight id elsewhere (records, house claims, payouts),
// so the loops only need the live cards.
const { ethers } = require('ethers');

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11'; // same address on Base and most chains
const MC_ABI = ['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])'];
const ABI = [
  'function cardCount() view returns (uint256)',
  'function getCard(uint256) view returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)',
  'function getBridges(uint256) view returns (address, address)',
];
const IFACE = new ethers.Interface(ABI);
const ZERO = ethers.ZeroAddress;
const b8 = (h) => ethers.toUtf8String(ethers.getBytes(h)).replace(/\0+$/, '');

const books = new Map(); // rounds address -> book

function cardBook(rounds, provider, { ttlMs = 20000 } = {}) {
  const k = rounds.toLowerCase();
  if (books.has(k)) return books.get(k);
  const c = new ethers.Contract(rounds, ABI, provider);
  const mc = new ethers.Contract(MULTICALL3, MC_ABI, provider);
  const cards = []; // index -> { i, poolA, poolB, A, B, tA, tB, bo, ko, live, bridges: [a, b] | undefined }
  let at = 0, pending = null;

  const readCard = (i, g) => ({ i, poolA: g[0].toLowerCase(), poolB: g[1].toLowerCase(), tA: g[2], tB: g[3], A: b8(g[2]), B: b8(g[3]),
    live: g[4], bo: Number(g[5]), ko: g[6] });

  async function refresh() {
    const n = Number(await c.cardCount());
    if (!n) { cards.length = 0; return; }
    let rows = null;
    try {
      const res = await mc.aggregate3.staticCall([...Array(n).keys()].map((i) => ({ target: rounds, allowFailure: true, callData: IFACE.encodeFunctionData('getCard', [i]) })));
      rows = res.map((r) => (r.success ? IFACE.decodeFunctionResult('getCard', r.returnData) : null));
    } catch (e) { /* no multicall: read one by one below */ }
    for (let i = 0; i < n; i++) {
      const g = (rows && rows[i]) || await c.getCard(i);
      const old = cards[i];
      if (old) old.live = g[4]; // everything else about a card is fixed once it is added
      else cards[i] = readCard(i, g);
    }
    cards.length = n;
  }

  const book = {
    /** Every card (live and retired), refreshed at most every ttlMs. */
    async all() {
      if (Date.now() - at > ttlMs) {
        pending ||= refresh().then(() => { at = Date.now(); }).finally(() => { pending = null; });
        await pending;
      }
      return cards.slice();
    },
    /** Only the live cards. */
    async live() { return (await book.all()).filter((x) => x.live); },
    /** A card's bridge pools ([A, B], lowercase, null for none); fixed once the card exists, so read once. */
    async bridges(i) {
      const x = cards[i];
      if (x && x.bridges) return x.bridges;
      let br = [null, null];
      try { br = (await c.getBridges(i)).map((a) => (a === ZERO || /^0x0+$/.test(a) ? null : a.toLowerCase())); } catch (e) { /* contract from before bridges */ }
      if (x) x.bridges = br;
      return br;
    },
    /** Call after this server changes a card's live flag, so the next read sees it straight away. */
    invalidate() { at = 0; },
    /** How long live flags may be kept (the fight watch lengthens it: it hears every CardLive event). */
    setTtl(ms) { ttlMs = ms; },
  };
  books.set(k, book);
  return book;
}

module.exports = { cardBook, _reset: () => books.clear() };
