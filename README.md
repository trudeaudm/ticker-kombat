# Ticker Kombat

**Tokenized stocks fight live on Base. Price ticks throw the punches.**

Two Coinbase tokenized stocks (NVDAc vs TSLAc, AAPLc vs MSFTc …) step into the ring. Every price tick, whichever stock outperforms throws the hit, and bigger moves hit harder. A price jump fires the fighter's special move. Health tracks the running return gap, so a rally heals. A 2% lead is a knockout. Otherwise the better total return wins at the bell. Players back a fighter, and winners split the pool.

Built for Base **Stocks Maxxing Season** (Meme & Community Economies track).

## What's here

| Path | What |
|---|---|
| `server.js` | Serves the game and a small same-origin price API (live quotes and 1-minute history). |
| `web/index.html` | The game. One static file, no build step. Canvas arena, points mode, wallet connect, and the Base integration. |
| `src/KombatArena.sol` | Parimutuel arena. Players `back` a side in USDC before the bell ($0.10 to $10 each). Anyone can ring the `bell` (snapshots the Chainlink prices), call a `knockout` once the lead reaches `koBps`, or `settle` at the end. Winners `claim` pro rata, less a 3% fee. |
| `src/MockFeed.sol` | Testnet stand-in for a Chainlink tokenized-equity feed (8 decimals). |
| `test/` | Foundry tests (no dependencies). CI runs them on every push. |
| `script/Deploy.s.sol` | Deploys the arena to Base mainnet (real USDC) and opens a bout. Checks the feeds first. |

## Base integration (today)

- **Read my stocks**: on Base mainnet it reads your Coinbase tokenized stock balances with `balanceOfUI` (B20, multiplier-adjusted). The addresses come from base.org/stocks.
- **Main Event**: reads the current bout from the arena on Base mainnet, then backs a fighter with USDC (`approve` + `back`) and claims winnings.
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

## Deploy the contracts (Base mainnet)

> ⚠️ **The contract is unaudited and holds real USDC.** Launch limits are $0.10 minimum and $10 maximum per player per bout (`setStakeLimits`). The owner can `setPaused(true)` to stop new stakes and `cancel(id)` to refund a bout. Claims and refunds keep working while paused.

```bash
curl -L https://foundry.paradigm.xyz | bash && foundryup
forge test
cast wallet import deployer --interactive          # once; fund it with ~$2 of ETH on Base

FEED_A=0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4 TICK_A=TSLA \
FEED_B=0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2 TICK_B=GOOGL \
forge script script/Deploy.s.sol --rpc-url https://mainnet.base.org --broadcast --account deployer
```

- The script checks that each feed returns a fresh 8-decimal price before it opens anything.
- The feed addresses above are the Coinbase NAV feeds for TSLAc and GOOGLc listed by `api.coinbase.com/v1/tokenized-stocks/nav-feeds`. MSTRc is `0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a`. Chainlink's tokenized-equity feeds work too.
- Defaults: the bell rings 2 hours after deploy, the bout runs 1 day, and KO is a 3% lead. Override with `START`, `DURATION` and `KO_BPS`.
- To open the next bout on the same arena, add `ARENA=0x…`.
- Put the printed `KombatArena` address in `ARENA_ADDR` at the top of the wallet section in `web/index.html`, then push. For a quick test without a deploy, add `?arena=0x…` to the site URL.

Keepers (anyone can call them, from a cron or by hand):

```bash
cast send $ARENA "bell(uint256)" 1 --rpc-url https://mainnet.base.org --account deployer      # after START
cast send $ARENA "knockout(uint256)" 1 ...                                                   # whenever the lead hits KO
cast send $ARENA "settle(uint256)" 1 ...                                                     # after END
```

## Roadmap to the Dec 12 submission

- [x] Live mode: real market prices in market hours, real replay when closed
- [ ] Mainnet arena with real Chainlink feeds and a keeper that rings the bell and settles
- [ ] "Claim as stock": swap winnings into the winning tokenized stock via Aerodrome
- [ ] Shareable KO clip and frame cards for Farcaster and Base App
- [ ] Daily fight card and a season leaderboard

Demo prices are simulated from reference levels. Coinbase tokenized stocks are available only to eligible non-US users. This is not investment advice.
