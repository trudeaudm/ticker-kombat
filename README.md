# Ticker Kombat

**Tokenized stocks fight live on Base. Price ticks throw the punches.**

Two Coinbase tokenized stocks (NVDAc vs TSLAc, AAPLc vs MSFTc …) step into the ring. Every price tick, whichever stock outperforms throws the hit, and bigger moves hit harder. A price jump fires the fighter's special move. Health tracks the running return gap, so a rally heals. A 2% lead is a knockout. Otherwise the better total return wins at the bell. Players back a fighter, and winners split the pool.

Built for Base **Stocks Maxxing Season** (Meme & Community Economies track).

## What's here

| Path | What |
|---|---|
| `server.js` | Serves the game and a small same-origin price API (live quotes and 1-minute history). |
| `web/index.html` | The game. One static file, no build step. Canvas arena, points mode, wallet connect, and the Base integration. |
| `src/KombatArena.sol` | Parimutuel arena. Players `back` a side in USDC before the bell. Anyone can ring the `bell` (snapshots the Chainlink prices), call a `knockout` once the lead reaches `koBps`, or `settle` at the end. Winners `claim` pro rata, less a 3% fee. |
| `src/MockFeed.sol` | Testnet stand-in for a Chainlink tokenized-equity feed (8 decimals). |
| `test/` | Foundry tests (no dependencies). CI runs them on every push. |
| `script/Deploy.s.sol` | Deploys mock feeds and the arena to Base Sepolia, and opens a bout one hour out. |

## Base integration (today)

- **Read my stocks**: on Base mainnet it reads your Coinbase tokenized stock balances with `balanceOfUI` (B20, multiplier-adjusted). The addresses come from base.org/stocks.
- **Back with USDC**: on Base Sepolia it calls `approve` and then `KombatArena.back(latestBoutId, side, amount)`.
- **Points mode** works with no wallet, so anyone can play instantly.

## Where the punches come from

| When | Source | KO lead |
|---|---|---|
| US market open | **Live**: market quotes polled every 1.5s through `server.js` (`/api/quote`) | 0.2% |
| Market closed | **Replay**: a real stretch of the last sessions, 1-minute closes, one minute per tick (`/api/history`) | 1% |
| No server (e.g. a preview of `web/index.html` on its own) | **Simulated** ticks, labelled on screen with the reason | 2% |

`server.js` has no dependencies. It serves `web/` and fetches prices from Yahoo Finance's public chart endpoint, caching server-side so players share upstream requests. That endpoint is unofficial and fine for a demo. For production, swap it for a keyed feed like Finnhub or Polygon inside `chart()`. Pyth Hermes now needs a paid key, which starts at $500 a month.

The onchain arena settles on Chainlink tokenized-equity feeds. Chainlink updates on a 0.5% move or a 24h heartbeat, which is right for settlement but too slow to animate.

## Deploy the site (Render)

On Render, go to **New → Blueprint** and pick this repo. `render.yaml` creates a free Node web service running `node server.js`. Locally, run `node server.js` and open http://localhost:10000.

## Deploy the contracts (Base Sepolia)

```bash
curl -L https://foundry.paradigm.xyz | bash && foundryup
forge test
cast wallet import deployer --interactive          # once
forge script script/Deploy.s.sol --rpc-url https://sepolia.base.org --broadcast --account deployer
```

Get test ETH from a Base Sepolia faucet and test USDC from faucet.circle.com. Paste the printed `KombatArena` address into **Your corner → Arena contract** in the game. Then tick "Back with USDC" on the fight card.

To run a bout: call `bell(id)` after the start time, update the mock feeds with `cast send <feed> "set(int256)" <price>`, then call `knockout(id)` or `settle(id)`. On mainnet, point `createBout` at the real Chainlink tokenized-equity feeds and schedule bouts during US market hours.

## Roadmap to the Dec 12 submission

- [x] Live mode: real market prices in market hours, real replay when closed
- [ ] Mainnet arena with real Chainlink feeds and a keeper that rings the bell and settles
- [ ] "Claim as stock": swap winnings into the winning tokenized stock via Aerodrome
- [ ] Shareable KO clip and frame cards for Farcaster and Base App
- [ ] Daily fight card and a season leaderboard

Demo prices are simulated from reference levels. Coinbase tokenized stocks are available only to eligible non-US users. This is not investment advice.
