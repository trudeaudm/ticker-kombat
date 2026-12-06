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

## Modes

- **Sprint (60s)**: a boxing ring. Every tick, the outperformer lands a punch.
- **Marathon (full session)**, off for now and kept on the `marathon-mode` branch: the whole last trading session, one real minute per stride, on a race course. The sky runs from sunrise to sunset as the session plays out. Leaders pull ahead. A stock's up-minute clears the candle hurdles and a down-minute trips over them. Big up-moves fire the fighter's special, and big down-moves make it stumble. When the runners are side by side, they trade punches. A big enough lead "laps" the other runner, otherwise it's decided at the closing bell.

## Where the punches come from

| Source | When | Notes |
|---|---|---|
| **Live Base pools** (Aerodrome/Uniswap via DexScreener) | Sprint, 24/7 including weekends | Polled every 2s and cached server-side |
| **Base pool tape** (the same pool's 1-min candles via GeckoTerminal, gaps forward-filled) | Marathon, and Sprint if a live read fails | Last ~1,000 minutes, cached 5 min |
| Simulated | No server reachable | Labelled on screen |

Every price is onchain on Base. There are no off-chain market data feeds. A stock without an eligible pool (MSFTc, for now) doesn't fight.

**Pool tiers.** Each Coinbase tokenized stock is matched to its deepest pool on Base. Pools with $250k or more of liquidity go on the main card (`MAIN_LIQ`). Pools from $25k to $250k become **wildcard** fights: thinner, swingier and marked in red (`WILD_LIQ`). Anything thinner is excluded, and so is any stock whose pool traded less than $1k in the last 5 minutes (`MIN_VOL5`, checked every minute). On Nov 29, 2026 the deepest pools held $0.46M to $2.6M (e.g. AMZNc $2.64M, NVDAc $2.42M, GOOGLc $1.69M), with roughly 20 to 1,250 trades an hour even on a Sunday. MSFTc had no pool.

**Volatility scaling.** The KO lead is set per fight: 1.25 × the pair's relative 1-minute volatility (from the pool tape) × √(minutes the fight covers). On top of that, no single tick can move the fight more than 35% of the KO lead. So a wild pool doesn't one-shot anyone, and calm pairs still produce knockouts.

**Manipulation.** Pool prices drive the free points fights only. Someone could push a thin pool for a few seconds, which is why the damage cap and tiers exist. Real-money Main Event bouts settle on Chainlink/Coinbase NAV feeds onchain, never on pool prices.

## Deploy the site (Render)

On Render, go to **New → Blueprint** and pick this repo. `render.yaml` creates a free Node web service running `node server.js`. Locally, run `node server.js` and open http://localhost:10000.

**Updates never land mid-fight.** Auto-deploy is off. On each push to main, `.github/workflows/deploy.yml` asks the live site `GET /api/deploy-ok` (deploy.js) and calls the service's Render deploy hook only when no fight with USDC on it is running or starting within the next few minutes (it deploys anyway after 30 minutes; run the workflow by hand with **force** to deploy at once). The service has a disk, so Render stops the old instance before starting the new one and every deploy has a short gap: the server shuts down gracefully (keeper passes finish their transactions, `/healthz` turns 503), open pages show RECONNECTING and carry on, and a page never reloads itself (it offers a refresh only when no fight is on screen). Setup: repository secret `RENDER_DEPLOY_HOOK` = the service's Deploy Hook URL. Server env: `DEPLOY_HOLD=1` holds all deploys; `DEPLOY_PRE_S` / `DEPLOY_CLEAR_S` / `DEPLOY_LATE_S` tune the window (90 / 240 / 300 s).

## Deploy the contracts (Base mainnet)

> ⚠️ **The contract is unaudited and holds real USDC.** Launch limits are $0.10 minimum and $10 maximum per player per bout (`setStakeLimits`). The owner can `setPaused(true)` to stop new stakes and `cancel(id)` to refund a bout. Claims and refunds keep working while paused.

```bash
curl -L https://foundry.paradigm.xyz | bash && foundryup
forge test
cp .env.example .env        # put the deployer key in PRIVATE_KEY (with 0x). Never commit .env
forge script script/Deploy.s.sol --rpc-url base --broadcast
```

Use a fresh wallet that holds only about $2 of ETH on Base for gas. The script reads `.env`, checks that each feed returns a fresh 8-decimal price, deploys `KombatArena`, and opens TSLA vs GOOGL. The arena address appears in the output and in `broadcast/Deploy.s.sol/8453/run-latest.json`. Put it in `ARENA_ADDR` in `web/index.html` and push, and Render redeploys. To open later bouts on the same arena, set `ARENA=` in `.env`.

- The default feeds are Coinbase's NAV feeds for TSLAc and GOOGLc (from `api.coinbase.com/v1/tokenized-stocks/nav-feeds`). MSTRc is `0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a`. Chainlink tokenized-equity feeds also work.
- Defaults: the bell rings 2 hours after deploy, the bout runs 1 day, and KO is a 3% lead (`START`, `DURATION`, `KO_BPS`).

### Keeper (automatic)

`bell`, `knockout` and `settle` are permissionless, so any wallet can call them. `.github/workflows/keeper.yml` runs `script/keeper.sh` about every 5 minutes. For each recent bout it simulates each call and sends only the ones that would succeed, so idle runs cost nothing.

Setup, once:
1. Create a new wallet just for the keeper and send it about $1 of ETH on Base. Each call costs a fraction of a cent. It needs no other permissions.
2. In the repo, go to **Settings → Secrets and variables → Actions → New repository secret**. Name it `KEEPER_PRIVATE_KEY` and paste that wallet's key.
3. Optionally, set a repository **variable** `ARENA` to point at a different arena.

Run it by hand any time from **Actions → keeper → Run workflow**. Manual calls:

```bash
cast send $ARENA "bell(uint256)" 1 --rpc-url https://mainnet.base.org --account deployer      # after START
cast send $ARENA "knockout(uint256)" 1 ...                                                   # whenever the lead hits KO
cast send $ARENA "settle(uint256)" 1 ...                                                     # after END
```

## Live fights (real USDC, 24/7)

`src/KombatRounds.sol` runs every fight card on a loop: a **5-minute wager window**, then the fight, then the next window. A window nobody bets in just rolls on to the next 5 minutes, without touching the chain.

- **Rounds:** each round lasts one minute. The keeper snapshots each stock's pool price accumulator at the bell, then about 30s and about 60s later (`observe` on Uniswap v3 / Aerodrome Slipstream pools, `currentCumulativePrices` on Aerodrome v2 pools). A stock's round score is its return from the first 30-second TWAP to the second. The higher score wins the round.
- **Main card, best of three:** 5:00 wagers, R1, a 1:00 break with wagers open, R2, another break, then R3. First to two round wins takes the fight. A round won by the card's KO line (default 1%) is a **knockout** and ends it immediately.
- **Wildcards:** a 5:00 window, then a single round.
- **Shared pool, equal shares:** every dollar is one share, before the fight and in the breaks alike. Winners split the pot pro rata to their stakes, minus the fee (5%; the owner can change it any time with `setFee`, 0-15% from the next deploy, 0-10% on the current one), so the payout shown on a bet button is a snapshot that changes as bets come in. (Matched fixed-odds bets backed by the house may come later.)
- **Stakes:** $0.10 to $10 per player per fight.

**Refunds:** a fight refunds if nobody backed one side at the first bell, if it ends level, if a pool read fails, or if a snapshot lands more than 15s late. A fight nobody finishes becomes refundable by itself, and the card moves on to its next window.

**Manipulation:** using TWAPs instead of spot means an attacker has to hold a pool's price for 30 seconds, not one block. Stakes are capped at $10, so that's rarely worth the cost.

**Keeper:** `keeper/rounds.js` runs inside `server.js` when the Render service has `ROUNDS` and `KEEPER_PRIVATE_KEY` set. Every 4 seconds it calls `dueRounds()` and sends one `checkpoint(ids)` transaction for everything due. Each round with bets costs 3 small transactions (snapshots are batched across cards), so roughly $0.01 to $0.03 of gas on Base. An idle minute costs nothing. If the free Render service sleeps, nobody can place new bets either, and any round that was running refunds.

**Deploy:** `script/DeployRounds.s.sol` takes `STOCKS`, `POOLS` and `TICKS` (comma-separated, two per card) plus `BOS` (3 or 1 per card), checks every pool is stock/USDC, and detects each pool's type onchain. The step-by-step is in the Cursor prompt.

## Marathon (real USDC, bet the whole race)

`src/KombatMarathon.sol` runs two-stock races on a schedule (hourly by default, 24/7), with `web/marathon.html` as the race page. Open `/marathon.html?demo` to watch a simulated race at 40x speed before the contract is deployed.

- **Timeline:** 30 minutes of pre-race betting, the start gun, 5 minutes with betting paused while the start price is measured, in-race betting until 15 minutes before the finish, then the finish price. Times are set per track (`period`, `phase`, `duration`, `preOpen`, `closeBefore`).
- **Settlement:** each stock's return from its 5-minute start TWAP to its 5-minute finish TWAP, read from its Base pool (`observe` or `currentCumulativePrices`). The higher return wins. Only onchain pool prices are used.
- **Odds:** a bet buys tickets. Pre-race, $1 buys 1 ticket. In-race, $1 buys 0.5 / P(runner wins) tickets, times a late discount that slides from 1.0 to 0.5 at the cutoff. P = Φ(lead / (σ·√minutes left)), where the lead is the return gap from the start TWAP to a TWAP over the last 1 to 2 minutes, and σ is the track's 1-minute volatility of the return gap (`node script/sigma.js A B`). P is clamped to 5%..95%. Winners split the pot pro rata to tickets, minus 3%. Bets pass `minTickets`, so a bet reverts if the odds moved more than the player accepted.
- **Stakes:** $0.10 to $10 per wallet per race.
- **Manipulation:** the live lead is a TWAP from a mark at least 60 seconds old up to the bet's own block, so a price pushed in the bet's block counts for nothing. If marks go stale (10 minutes), in-race betting pauses.
- **Refunds:** one side empty at the finish, a dead heat, a pool read failing, or a snapshot more than 2 minutes late. A race nobody finishes becomes refundable by itself.
- **Keeper:** `keeper/marathon.js` runs inside `server.js` when `MARATHON` and `KEEPER_PRIVATE_KEY` are set. It takes the start and finish snapshots and an odds mark every 2 minutes while betting is open (about 30 small transactions per race-hour per track). Bets also take marks themselves.
- **Adjustable length:** `reschedule(track, period, phase, duration, preOpen, closeBefore)` moves a track to a new schedule for races that haven't opened yet; `addSchedule(...)` runs another length on the same pools side by side (e.g. hourly plus a daily market-session race). Owner only.

Race length is adjustable after deploy, by the owner (the deployer wallet). Load the key into the shell without printing it, then run one `cast send`:
```bash
set -a; source .env; set +a      # loads PRIVATE_KEY and MARATHON, prints nothing
# switch track 0 to the new schedule. Races that already opened finish on their old times.
cast send $MARATHON "reschedule(uint256,uint32,uint32,uint32,uint32,uint32)" 0 <period> <phase> <duration> <preOpen> <closeBefore> --rpc-url base --private-key $PRIVATE_KEY
# or run a second schedule on the same two stocks alongside the first
cast send $MARATHON "addSchedule(uint256,uint32,uint32,uint32,uint32,uint32)" 0 <period> <phase> <duration> <preOpen> <closeBefore> --rpc-url base --private-key $PRIVATE_KEY
cast call $MARATHON "trackCount()(uint256)" --rpc-url base   # the new schedule is track count - 1
```
All values are in seconds. Races start at `epoch x period + phase` (UTC):

| Race length | period | phase | duration | preOpen | closeBefore |
|---|---|---|---|---|---|
| 1 hour, every hour | 3600 | 0 | 3600 | 1800 | 900 |
| 6 hours, at 00/06/12/18 UTC | 21600 | 0 | 21600 | 3600 | 3600 |
| 24 hours, from 00:00 UTC | 86400 | 0 | 86400 | 7200 | 7200 |
| US market session, 9:30 to 4:00 ET in winter | 86400 | 52200 | 23400 | 3600 | 3600 |

Rules: `duration` can't exceed `period`, `closeBefore` must be at least 300, and `duration` must be at least `closeBefore` + 600. During US daylight saving time, use phase 48600 for the market session. `reschedule` gives the track a new id. The race page picks it up by itself, and keeps showing the old schedule until its last open race finishes.

- **Deploy:** `script/DeployMarathon.s.sol` with `M_STOCKS`, `M_POOLS`, `M_TICKS` and `M_SIGMAS`. The step-by-step is in the Cursor prompt.

## Live trade feed

The arena throws one punch per real trade in the pool each side is scored on. `swaps.js` reads those trades from Base:

- **Websocket first.** With `BASE_RPC` on Alchemy (or QuickNode) the server opens one websocket to the same endpoint and subscribes to the Swap logs of every watched pool (`eth_subscribe` logs), so each trade arrives the moment its block lands. `BASE_WSS` sets the socket URL explicitly (`wss://…`), or `off` for polling only.
- **Never loses trades.** If the socket drops it reconnects with backoff, resubscribes and backfills the gap with one `eth_getLogs`; while it is down the feed polls every 2s. A keepalive every 15s restarts a stalled socket, and a safety poll every 30s (`SWAPS_SAFETY_MS`) restarts it if it ever missed a trade. Trades are deduplicated by block and log index.
- **Wagered fights are always watched.** The fight recorder (`keeper/records.js`) follows every fight with USDC staked whether or not anyone is watching, so records, share images and My wagers history are complete. Points fights run in the player's own browser, which watches them. Everyone watching a fight reads the same shared feed.
- **Browsers long-poll** `/api/swaps?…&wait=8`: the reply comes as soon as a trade lands. `GET /api/swaps/status` shows the websocket, drops, missed trades and who is watching each pool.

## House seed

If a fight or race has bets on only one side 30 seconds before its bell, the house wallet backs the empty side with a small stake. The lone player then gets a real contest instead of a refund. `keeper/house.js` runs inside `server.js` and calls the normal `back()`, so the contracts are unchanged.

- Env on Render: `HOUSE_PRIVATE_KEY` (its own wallet holding USDC plus a little ETH), `HOUSE_SEED` (default 0.5 USDC) and `HOUSE_DAILY_CAP` (default 10 USDC per UTC day). The daily counter lives in memory, so a restart resets it. The wallet's USDC balance is the hard limit.
- It approves the contracts once, and automatically claims back anything it wins or gets refunded.
- Nobody betting at all still means no fight and no gas.

## Auto-payouts

Collecting a win is the player's moment: the **Collect winnings** button pays out and plays a celebration (`web/collect.js`). Everything else is sent automatically.

- `claimForMany(ids, players)` on `KombatRounds` and `KombatMarathon` is permissionless but only ever pays each player's own wallet. Refunds are payable at once. Winnings become payable only `SWEEP_DELAY` (24 hours) after the fight or race settles, so the keeper can't beat the player to the button. Entries that aren't payable yet are skipped, and a transfer that fails (for example a blocklisted wallet) is skipped and left claimable, so one bad entry never blocks the batch.
- `keeper/payouts.js` runs inside `server.js` when `KEEPER_PRIVATE_KEY` and `ROUNDS`/`MARATHON` are set (`PAYOUTS=off` turns it off). It learns who bet from `Backed` logs, checks every 20 seconds, and batches up to 25 payouts per transaction (about $0.002 each on Base). Its progress is saved in `DATA_DIR/payouts.json`. Status: `/api/payouts/status`.
- **After a Rounds redeploy:** pause the old contract (`setPaused(true)`: no new bets; scoring and claims still work), set `ROUNDS` to the new address and `ROUNDS_DRAIN` to the old one. The keeper keeps scoring the old contract's staked fights and payouts keeps refunding and sweeping them; the site reads the live address from `/api/contracts`. Remove `ROUNDS_DRAIN` once its last bets are paid (24h after its last fight settles).
- Contracts deployed before this feature (`ROUNDS_V1`, `MARATHON_V1` in the pages) have no `claimForMany`. The keeper skips them, and the pages keep old fights claimable by hand.

## Stock rewards

Winners can take their payout as **the stock that won** instead of USDC. Turn on **Stock rewards** in the Live fights panel. When you claim, the game claims your USDC and then buys the winning stock with it through that stock's own Base pool, using `src/StockSwapper.sol`.

- **No changes to the fight contracts.** The swapper is a small, stateless, ownerless helper that never holds funds. It only trades USDC into the stock of the pool you name, and the pool can't pull more USDC than you offered.
- **Slippage protection:** the minimum out is 3% under the live pool price. If the swap can't meet it, only that swap reverts and you keep USDC. Pools thinner than 50x the payout are skipped automatically, and that part stays in USDC.
- **One tap** in smart wallets that support batched calls (EIP-5792): claim, approve and swap together. Other wallets confirm each step.
- **USDC stays the default** so anyone can play. Set `STOCK_DEFAULT=true` in `web/index.html` to make stock payouts the default later.
- Deploy with `forge script script/DeploySwapper.s.sol --rpc-url base --broadcast`, then set `SWAPPER_ADDR` in `web/index.html`.

## Sign in with Base (wallets, free gas, Quick bets)

The Connect wallet button opens a picker (`web/wallet.js`):

- **Sign in with Base** uses Base Account. New players create an account with a passkey in one tap (no app, extension or seed phrase), and people who already have a Base or Coinbase wallet sign in with the same button. Keys stay with the player; the site never holds them. The SDK is served from `web/vendor/` (`@base-org/account` 2.6.0, Apache-2.0), loaded only when the picker opens.
- **Browser wallets** (MetaMask, Rabby, the Coinbase Wallet extension, …) are found through EIP-6963 and work as before.

Free gas and Quick bets are off until you set `PAYMASTER_URL` on Render:

1. In the Coinbase Developer Platform, open Paymaster, pick **Base mainnet**, copy the endpoint URL and fund or enable the gas policy. In its contract allowlist add USDC `0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`, Arena, KombatRounds and KombatMarathon (and the StockSwapper once deployed), and set a per-user limit.
2. Paste the URL into Render as `PAYMASTER_URL` (never in chat or in the repo). It stays on the server: browsers and the wallet only see `/api/paymaster`, which forwards a request only when every call goes to those contracts, USDC or Base Account's spend-permission manager.
3. Optional caps: `PAYMASTER_WALLET_CAP` (sponsored operations per wallet per UTC day, default 40), `PAYMASTER_DAILY_CAP` (all players, default 1000), `PAYMASTER_ALLOW` (extra comma-separated contract addresses).

With it on, Base Account players get free gas. **Quick bets** are off unless you also set `QUICK_BETS=1` (in the Coinbase Wallet app the sub account's funding request failed with "Error generating transaction", Dec 2026). With both on, Base Account players get **Quick bets**: the site gets its own Base Account sub account. The first bet asks the player to approve a spend limit from their main account; after that bets go through without a popup. Winnings are claimed into that sub account, which the player owns and sees in their Base Account. Tester sign-in accepts smart wallet signatures (ERC-1271/6492), checked on Base through `BASE_RPC`.

## Roadmap to the Dec 12 submission

- [x] Live mode: real market prices in market hours, real replay when closed
- [ ] Mainnet arena with real Chainlink feeds and a keeper that rings the bell and settles
- [ ] "Claim as stock": swap winnings into the winning tokenized stock via Aerodrome
- [ ] Shareable KO clip and frame cards for Farcaster and Base App
- [ ] Daily fight card and a season leaderboard

Demo prices are simulated from reference levels. Coinbase tokenized stocks are available only to eligible non-US users. This is not investment advice.
