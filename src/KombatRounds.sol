// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./KombatArena.sol";

/// @notice Uniswap v3 / Aerodrome Slipstream (concentrated liquidity) oracle subset.
interface IV3Pool {
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
    function token0() external view returns (address);
    function token1() external view returns (address);
}

/// @notice Aerodrome / Velodrome v2 pool oracle subset. Cumulatives include the current second.
interface IV2Pool {
    function currentCumulativePrices() external view returns (uint256 reserve0Cumulative, uint256 reserve1Cumulative, uint256 blockTimestamp);
    function token0() external view returns (address);
    function token1() external view returns (address);
}

/// @title Ticker Kombat fights
/// @notice Real-USDC fights between two tokenized stocks, 24/7, settled on their Base pools.
///
///   Every round lasts one minute. The keeper snapshots each pool's price accumulator at the bell,
///   ~30s later and ~30s after that. A stock's round score is its return from the first 30-second
///   TWAP to the second, so a single-block push of a pool barely moves anything. Higher score wins
///   the round; equal scores are a drawn round.
///
///   Every card loops: a 5-minute wager window, then the fight, then the next 5-minute window.
///   A window with no bets on both sides simply rolls on to the next 5 minutes; nothing hits the chain.
///
///   Single-round cards (bo = 1, wildcards): one round decides it.
///   Best-of-three cards (bo = 3, main card):
///     wagers 5:00 | R1 1:00 | break 1:00 (wagers) | R2 1:00 | break 1:00 (wagers) | R3 1:00
///   First to two round wins takes it. A round won by `ko` or more is a knockout and ends the fight.
///
///   Fair late bets: a stake buys shares at the odds of the moment. weight = 0.5 / P(side wins),
///   with P from the current round score assuming each remaining round is a coin flip.
///   Before the fight (and at 1-1) both sides are 1.0x. Backing a 1-0 leader is 0.67x, the
///   trailer 2.0x. Winners split the pot pro rata to shares, minus the fee.
///
///   Refunds: nobody on one side at the first bell, a fight that ends level, a pool read failing,
///   or a snapshot more than GRACE late. A fight nobody finishes becomes refundable on its own.
///   Fights with no bets never touch the chain.
///
///   Payouts: players collect with `claim`. Anyone (in practice the keeper) may also call `claimForMany`,
///   which only ever pays the player's own wallet: refunds at once, winnings once they have sat
///   unclaimed for SWEEP_DELAY (24h), so collecting a win stays the player's moment.
contract KombatRounds {
    uint256 public constant LEG = 30;
    uint256 public constant SWEEP_DELAY = 24 hours; // winnings unclaimed this long may be sent by claimForMany
    uint256 public constant WINDOW = 300; // pre-fight wager window
    uint256 public constant BREAK = 60; // between rounds
    uint256 public constant GRACE = 180; // a keeper outage (e.g. a server redeploy) shorter than this never voids a fight
    uint256 public constant W1 = 10_000; // weight 1.0x in bps
    uint256 constant ONE = 1e12; // scores are returns in units of 1e-12

    struct Side {
        address pool;
        uint8 kind; // 1 = v3 / Slipstream, 2 = Aerodrome v2
        bool inv; // stock is token1, so the pool's price must be inverted
    }

    struct Card {
        Side a;
        Side b;
        bytes8 tickA;
        bytes8 tickB;
        bool live;
        uint8 bo; // 1 or 3 rounds
        uint64 ko; // round-score lead that is a knockout (1e-12 units), 0 = off
        uint64 cur; // index of the card's current fight
        uint64 bell; // first bell of the current fight, if nobody has bet yet
    }

    struct Snap {
        uint64 t;
        int256 a0; // v3: tickCumulative. v2: reserve0Cumulative
        uint256 a1; // v2: reserve1Cumulative
        int256 b0;
        uint256 b1;
    }

    struct Fight {
        uint128 amtA; // USDC staked (refund basis)
        uint128 amtB;
        uint128 shA; // weighted shares (payout basis)
        uint128 shB;
        uint8 round; // rounds completed
        uint8 stage; // snapshots taken in the current round (0..2)
        uint8 winsA;
        uint8 winsB;
        uint8 result; // 0 pending, 1 A wins, 2 B wins, 3 refund
        bool ko;
        uint64 bell; // first bell, fixed by the first bet
        int256 lastA; // last round's scores
        int256 lastB;
    }

    IERC20 public immutable token;
    address public owner;
    address public treasury;
    uint16 public feeBps = 300;
    uint256 public minStake = 0.1e6;
    uint256 public maxStake = 10e6;
    bool public paused;

    Card[] internal cards;
    mapping(uint256 => Fight) internal fights;
    mapping(uint256 => Snap[3]) internal snaps;
    mapping(uint256 => mapping(address => uint256)) public amtA;
    mapping(uint256 => mapping(address => uint256)) public amtB;
    mapping(uint256 => mapping(address => uint256)) public shA;
    mapping(uint256 => mapping(address => uint256)) public shB;
    mapping(uint256 => mapping(address => bool)) public claimed;
    uint256 public feesOwed;
    mapping(uint256 => uint64) public settledAt;

    event CardAdded(uint256 indexed card, address poolA, address poolB, bytes8 tickA, bytes8 tickB, uint8 bo, uint64 ko);
    event Backed(uint256 indexed id, address indexed who, uint8 side, uint256 amount, uint256 shares);
    event Snapped(uint256 indexed id, uint8 round, uint8 stage, uint64 t);
    event RoundDone(uint256 indexed id, uint8 round, int256 scoreA, int256 scoreB, uint8 winsA, uint8 winsB);
    event Settled(uint256 indexed id, uint8 result, bool ko);
    event Claimed(uint256 indexed id, address indexed who, uint256 amount);
    event DeliveryFailed(uint256 indexed id, address indexed who, uint256 amount);

    error NotOwner();
    error BadParams();
    error BadPool();
    error Closed();
    error Paused();
    error OverCap();
    error Nothing();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IERC20 _token, address _treasury) {
        token = _token;
        owner = msg.sender;
        treasury = _treasury;
    }

    // ------------------------------------------------------------- schedule

    function fightId(uint256 card, uint256 index) public pure returns (uint256) {
        return (card << 64) | index;
    }

    /// @notice The card's current fight index and its first bell. Windows nobody bets in roll forward
    ///         5 minutes at a time; a finished (or abandoned) fight hands over to the next index.
    function current(uint256 card) public view returns (uint256 cur, uint256 bell) {
        Card storage k = cards[card];
        cur = k.cur;
        bell = k.bell;
        Fight storage f = fights[fightId(card, cur)];
        if (f.amtA + f.amtB == 0) return (cur, _roll(bell));
        if (f.result == 0 && block.timestamp > _deadline(card, f.bell)) return (cur + 1, _roll(_deadline(card, f.bell) + WINDOW));
        return (cur, f.bell);
    }

    /// @notice When round r (0-based) of a fight starts.
    function roundStart(uint256 id, uint256 r) public view returns (uint256) {
        uint256 b = fights[id].bell;
        if (b == 0) (, b) = current(id >> 64);
        return b + (LEG * 2 + BREAK) * r;
    }

    /// @notice Wagers are open before the first bell and in each break between rounds.
    function bettingOpen(uint256 id) public view returns (bool) {
        uint256 c = id >> 64;
        (uint256 cur, uint256 bell) = current(c);
        if ((id & type(uint64).max) != cur) return false;
        Fight storage f = fights[id];
        if (f.result != 0 || f.stage != 0) return false;
        if (f.round == 0) return block.timestamp < bell;
        return f.round < cards[c].bo && block.timestamp < roundStart(id, f.round);
    }

    /// @notice Current share weights (bps, 10000 = 1.0x) for backing A and B. 0 = that side can no longer win.
    function weights(uint256 id) public view returns (uint256 wA, uint256 wB) {
        Fight storage f = fights[id];
        uint256 bo = cards[id >> 64].bo;
        if (bo != 3) return (W1, W1);
        uint256 n = bo - f.round; // rounds left
        uint256 total = 2 << n; // 2 * 2^n
        uint256 pA;
        uint256 pB;
        for (uint256 x; x <= n; x++) {
            uint256 ways = _choose(n, x);
            uint256 a = f.winsA + x;
            uint256 b = f.winsB + (n - x);
            if (a > b) pA += 2 * ways;
            else if (b > a) pB += 2 * ways;
            else {
                pA += ways;
                pB += ways;
            }
        }
        wA = pA == 0 ? 0 : _cap((W1 * total) / (2 * pA));
        wB = pB == 0 ? 0 : _cap((W1 * total) / (2 * pB));
    }

    // ---------------------------------------------------------------- admin

    /// @notice Add a fight card. Each pool must pair the stock with a stablecoin; type and token
    ///         order are detected onchain. bo = 1 (single round) or 3 (best of three).
    function addCard(
        address stockA,
        address poolA,
        address stockB,
        address poolB,
        bytes8 tickA,
        bytes8 tickB,
        uint8 bo,
        uint64 ko
    ) external onlyOwner returns (uint256 id) {
        if (bo != 1 && bo != 3) revert BadParams();
        Card storage c = cards.push();
        c.a = _side(stockA, poolA);
        c.b = _side(stockB, poolB);
        c.tickA = tickA;
        c.tickB = tickB;
        c.live = true;
        c.bo = bo;
        c.ko = ko;
        c.bell = uint64(block.timestamp + WINDOW);
        id = cards.length - 1;
        emit CardAdded(id, poolA, poolB, tickA, tickB, bo, ko);
    }

    function setCardLive(uint256 card, bool live) external onlyOwner {
        cards[card].live = live;
    }

    function setKo(uint256 card, uint64 ko) external onlyOwner {
        cards[card].ko = ko;
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
    }

    function setStakeLimits(uint256 min, uint256 max) external onlyOwner {
        if (min == 0 || min > max) revert BadParams();
        minStake = min;
        maxStake = max;
    }

    function setFee(uint16 bps, address _treasury) external onlyOwner {
        if (bps > 1000) revert BadParams();
        feeBps = bps;
        treasury = _treasury;
    }

    function transferOwnership(address o) external onlyOwner {
        owner = o;
    }

    function withdrawFees() external {
        uint256 f = feesOwed;
        feesOwed = 0;
        if (f > 0 && !token.transfer(treasury, f)) revert TransferFailed();
    }

    // -------------------------------------------------------------- players

    /// @param index the card's current fight (`current(card)`); a stake that lands after betting closes reverts.
    /// @param side 0 backs fighter A, 1 backs fighter B
    function back(uint256 card, uint256 index, uint8 side, uint256 amount) external {
        if (paused) revert Paused();
        if (card >= cards.length || !cards[card].live || side > 1 || amount < minStake) revert BadParams();
        uint256 id = fightId(card, index);
        if (!bettingOpen(id)) revert Closed();
        _sync(card);
        if (amtA[id][msg.sender] + amtB[id][msg.sender] + amount > maxStake) revert OverCap();
        (uint256 wA, uint256 wB) = weights(id);
        uint256 w = side == 0 ? wA : wB;
        if (w == 0) revert Closed();
        uint256 sh = (amount * w) / W1;
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        Fight storage f = fights[id];
        if (f.bell == 0) f.bell = cards[card].bell;
        if (side == 0) {
            amtA[id][msg.sender] += amount;
            shA[id][msg.sender] += sh;
            f.amtA += uint128(amount);
            f.shA += uint128(sh);
        } else {
            amtB[id][msg.sender] += amount;
            shB[id][msg.sender] += sh;
            f.amtB += uint128(amount);
            f.shB += uint128(sh);
        }
        emit Backed(id, msg.sender, side, amount, sh);
    }

    function claim(uint256 id) public {
        uint256 amt = claimable(id, msg.sender);
        if (amt == 0) revert Nothing();
        _settleAbandoned(id);
        claimed[id][msg.sender] = true;
        if (!token.transfer(msg.sender, amt)) revert TransferFailed();
        emit Claimed(id, msg.sender, amt);
    }

    function claimMany(uint256[] calldata ids) external {
        for (uint256 i; i < ids.length; i++) {
            if (claimable(ids[i], msg.sender) > 0) claim(ids[i]);
        }
    }

    /// @notice What `claimFor` would send `who` right now: a refund at once, winnings only after SWEEP_DELAY.
    function sweepable(uint256 id, address who) public view returns (uint256) {
        uint256 amt = claimable(id, who);
        if (amt == 0 || resultOf(id) == 3) return amt;
        return block.timestamp >= uint256(settledAt[id]) + SWEEP_DELAY ? amt : 0;
    }

    /// @notice Permissionless. Pays each `whos[i]` their refund, or winnings left unclaimed past SWEEP_DELAY,
    ///         from fight `ids[i]`, always to that player's own wallet. Anything not payable yet is skipped, and so
    ///         is a transfer that fails (left claimable), so one bad entry never blocks the rest. Returns how many were paid.
    function claimForMany(uint256[] calldata ids, address[] calldata whos) external returns (uint256 paid) {
        if (ids.length != whos.length) revert BadParams();
        for (uint256 i; i < ids.length; i++) {
            if (_deliver(ids[i], whos[i])) paid++;
        }
    }

    function _deliver(uint256 id, address who) internal returns (bool) {
        uint256 amt = sweepable(id, who);
        if (amt == 0) return false;
        _settleAbandoned(id);
        claimed[id][who] = true;
        try token.transfer(who, amt) returns (bool ok) {
            if (ok) {
                emit Claimed(id, who, amt);
                return true;
            }
        } catch {}
        claimed[id][who] = false;
        emit DeliveryFailed(id, who, amt);
        return false;
    }

    function _settleAbandoned(uint256 id) internal {
        if (fights[id].result == 0) _finish(id, 3, false);
    }

    /// @notice 0 pending, 1 A won, 2 B won, 3 refund. A fight nobody finished becomes a refund.
    function resultOf(uint256 id) public view returns (uint8) {
        uint8 res = fights[id].result;
        Fight storage f = fights[id];
        if (res == 0 && f.bell != 0 && block.timestamp > _deadline(id >> 64, f.bell)) return 3;
        return res;
    }

    function claimable(uint256 id, address who) public view returns (uint256) {
        uint8 res = resultOf(id);
        if (res == 0 || claimed[id][who]) return 0;
        Fight storage f = fights[id];
        if (res == 3) return amtA[id][who] + amtB[id][who];
        uint256 total = uint256(f.amtA) + f.amtB;
        uint256 net = total - (total * feeBps) / 10_000;
        if (res == 1) return f.shA == 0 ? 0 : (shA[id][who] * net) / f.shA;
        return f.shB == 0 ? 0 : (shB[id][who] * net) / f.shB;
    }

    // --------------------------------------------------------------- keeper

    /// @notice Permissionless. Advances each fight that is due; skips the rest, so a batch never reverts.
    function checkpoint(uint256[] calldata ids) external {
        for (uint256 i; i < ids.length; i++) {
            _checkpoint(ids[i]);
        }
    }

    /// @notice Fights that `checkpoint` would advance right now.
    function dueRounds() external view returns (uint256[] memory out) {
        uint256 n = cards.length;
        uint256[] memory tmp = new uint256[](n);
        uint256 k;
        for (uint256 c; c < n; c++) {
            uint256 id = fightId(c, cards[c].cur);
            if (_due(id)) tmp[k++] = id;
        }
        out = new uint256[](k);
        for (uint256 i; i < k; i++) {
            out[i] = tmp[i];
        }
    }

    // ---------------------------------------------------------------- views

    function cardCount() external view returns (uint256) {
        return cards.length;
    }

    function getCard(uint256 card)
        external
        view
        returns (address poolA, address poolB, bytes8 tickA, bytes8 tickB, bool live, uint8 bo, uint64 ko)
    {
        Card storage c = cards[card];
        return (c.a.pool, c.b.pool, c.tickA, c.tickB, c.live, c.bo, c.ko);
    }

    function getFight(uint256 id) external view returns (Fight memory) {
        return fights[id];
    }

    /// @notice The card's current fight: its id, first bell, whether wagers are open, and the share weights.
    function status(uint256 card) external view returns (uint256 id, uint256 bell, bool open, uint256 wA, uint256 wB) {
        uint256 cur;
        (cur, bell) = current(card);
        id = fightId(card, cur);
        open = bettingOpen(id);
        (wA, wB) = weights(id);
    }

    function getSnap(uint256 id, uint256 i) external view returns (Snap memory) {
        return snaps[id][i];
    }

    // ------------------------------------------------------------- internal

    /// @dev Latest time a fight that started at `bell` can still be running.
    function _deadline(uint256 card, uint256 bell) internal view returns (uint256) {
        return bell + (LEG * 2 + BREAK) * (cards[card].bo - 1) + 2 * LEG + 3 * GRACE;
    }

    /// @dev Next 5-minute boundary of an untouched window that has already passed.
    function _roll(uint256 bell) internal view returns (uint256) {
        if (bell > block.timestamp) return bell;
        return bell + WINDOW * ((block.timestamp - bell) / WINDOW + 1);
    }

    /// @dev Persist the rolled window, or hand over from an abandoned fight.
    function _sync(uint256 card) internal {
        (uint256 cur, uint256 bell) = current(card);
        Card storage k = cards[card];
        k.cur = uint64(cur);
        k.bell = uint64(bell);
    }

    function _target(uint256 id, Fight storage f) internal view returns (uint256) {
        return f.stage == 0 ? roundStart(id, f.round) : snaps[id][f.stage - 1].t + LEG;
    }

    function _due(uint256 id) internal view returns (bool) {
        Fight storage f = fights[id];
        if (f.result != 0 || uint256(f.amtA) + f.amtB == 0) return false;
        return block.timestamp >= _target(id, f);
    }

    function _checkpoint(uint256 id) internal {
        if (!_due(id)) return;
        Fight storage f = fights[id];
        if (block.timestamp > _target(id, f) + GRACE) return _finish(id, 3, false); // keeper too late
        if (f.round == 0 && f.stage == 0 && (f.amtA == 0 || f.amtB == 0)) return _finish(id, 3, false); // one-sided
        Card storage c = cards[id >> 64];
        (bool okA, int256 a0, uint256 a1) = _read(c.a);
        (bool okB, int256 b0, uint256 b1) = _read(c.b);
        if (!okA || !okB) return _finish(id, 3, false);
        uint8 st = f.stage;
        snaps[id][st] = Snap(uint64(block.timestamp), a0, a1, b0, b1);
        emit Snapped(id, f.round, st, uint64(block.timestamp));
        if (st < 2) {
            f.stage = st + 1;
            return;
        }
        f.stage = 0;
        _roundDone(id, f, c);
    }

    function _roundDone(uint256 id, Fight storage f, Card storage c) internal {
        int256 sa = _score(c.a, snaps[id], true);
        int256 sb = _score(c.b, snaps[id], false);
        f.lastA = sa;
        f.lastB = sb;
        f.round += 1;
        if (sa > sb) f.winsA += 1;
        else if (sb > sa) f.winsB += 1;
        emit RoundDone(id, f.round, sa, sb, f.winsA, f.winsB);
        int256 lead = sa - sb;
        if (c.bo == 3 && c.ko > 0 && (lead >= int256(uint256(c.ko)) || -lead >= int256(uint256(c.ko)))) {
            return _finish(id, lead > 0 ? 1 : 2, true);
        }
        uint256 need = c.bo / 2 + 1;
        if (f.winsA >= need) return _finish(id, 1, false);
        if (f.winsB >= need) return _finish(id, 2, false);
        if (f.round >= c.bo) return _finish(id, f.winsA > f.winsB ? 1 : f.winsB > f.winsA ? 2 : 3, false);
        // Can the trailer still win? If not (e.g. 1-0 with one round left), keep going: they can still draw it level.
    }

    function _finish(uint256 id, uint8 res, bool ko) internal {
        Fight storage f = fights[id];
        // A side with no shares can't be paid; treat that as a refund.
        if ((res == 1 && f.shA == 0) || (res == 2 && f.shB == 0)) res = 3;
        f.result = res;
        f.ko = ko;
        settledAt[id] = uint64(block.timestamp);
        if (res == 1 || res == 2) feesOwed += ((uint256(f.amtA) + f.amtB) * feeBps) / 10_000;
        Card storage k = cards[id >> 64];
        if ((id & type(uint64).max) == k.cur) {
            k.cur += 1; // next fight: a fresh 5-minute window starts now
            k.bell = uint64(block.timestamp + WINDOW);
        }
        emit Settled(id, res, ko);
    }

    function _read(Side storage s) internal view returns (bool ok, int256 x, uint256 y) {
        if (s.kind == 1) {
            uint32[] memory ago = new uint32[](1);
            try IV3Pool(s.pool).observe(ago) returns (int56[] memory tc, uint160[] memory) {
                return (true, int256(tc[0]), 0);
            } catch {
                return (false, 0, 0);
            }
        }
        try IV2Pool(s.pool).currentCumulativePrices() returns (uint256 r0, uint256 r1, uint256) {
            return (true, int256(r0), r1);
        } catch {
            return (false, 0, 0);
        }
    }

    /// @dev Return from the round's first 30s TWAP to its second, in units of 1e-12.
    function _score(Side storage s, Snap[3] storage sn, bool isA) internal view returns (int256) {
        int256 x0 = isA ? sn[0].a0 : sn[0].b0;
        int256 x1 = isA ? sn[1].a0 : sn[1].b0;
        int256 x2 = isA ? sn[2].a0 : sn[2].b0;
        if (s.kind == 1) {
            // average tick per leg, scaled by 1e6; one tick is a 1e-4 move, so 1e-6 tick = 100 score units
            int256 l1 = ((x1 - x0) * 1e6) / int256(uint256(sn[1].t - sn[0].t));
            int256 l2 = ((x2 - x1) * 1e6) / int256(uint256(sn[2].t - sn[1].t));
            int256 d = (l2 - l1) * 100;
            return s.inv ? -d : d;
        }
        // v2: average reserves per leg; price of token0 in token1 = avgReserve1 / avgReserve0 (the times cancel)
        uint256 r0a = uint256(x1 - x0);
        uint256 r0b = uint256(x2 - x1);
        uint256 r1a = isA ? sn[1].a1 - sn[0].a1 : sn[1].b1 - sn[0].b1;
        uint256 r1b = isA ? sn[2].a1 - sn[1].a1 : sn[2].b1 - sn[1].b1;
        if (r0a == 0 || r1a == 0 || r0b == 0 || r1b == 0) return 0;
        uint256 p1 = s.inv ? (r0a * 1e18) / r1a : (r1a * 1e18) / r0a;
        uint256 p2 = s.inv ? (r0b * 1e18) / r1b : (r1b * 1e18) / r0b;
        return int256((p2 * ONE) / p1) - int256(ONE);
    }

    function _choose(uint256 n, uint256 k) internal pure returns (uint256) {
        if (k == 0 || k == n) return 1;
        if (n == 2) return 2; // k == 1
        return 3; // n == 3, k == 1 or 2
    }

    function _cap(uint256 w) internal pure returns (uint256) {
        return w > 4 * W1 ? 4 * W1 : w;
    }

    function _side(address stock, address pool) internal view returns (Side memory s) {
        s.pool = pool;
        uint32[] memory ago = new uint32[](1);
        try IV3Pool(pool).observe(ago) returns (int56[] memory, uint160[] memory) {
            s.kind = 1;
        } catch {
            try IV2Pool(pool).currentCumulativePrices() returns (uint256, uint256, uint256) {
                s.kind = 2;
            } catch {
                revert BadPool();
            }
        }
        address t0 = IV3Pool(pool).token0();
        address t1 = IV3Pool(pool).token1();
        if (t0 == stock) s.inv = false;
        else if (t1 == stock) s.inv = true;
        else revert BadPool();
    }
}
