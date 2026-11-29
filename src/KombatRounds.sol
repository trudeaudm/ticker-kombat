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

/// @title Ticker Kombat rounds
/// @notice One-minute up/down fights between two tokenized stocks, 24/7, settled on their Base pools.
///
///   minute e        : betting is open for round (card, e). Players back side A or B with USDC.
///   lock  T0=(e+1)*60: betting closes. The keeper snapshots each pool's price accumulator.
///   T0 + ~30s       : second snapshot. Leg 1 = time-weighted average price over [s0, s1].
///   T0 + ~60s       : third snapshot.  Leg 2 = time-weighted average price over [s1, s2].
///
///   Each stock's score is its return from leg 1 to leg 2. The higher score wins. Winners split
///   the whole pot pro rata minus the fee. Using 30-second TWAPs (not spot) means a single-block
///   push of a pool barely moves the result.
///
///   Refunds: nobody on one side, an exact tie (e.g. neither pool traded), a pool read failing,
///   or a snapshot arriving more than GRACE late. Rounds nobody settles become refundable on their own.
///   Rounds with no bets never touch the chain.
contract KombatRounds {
    uint256 public constant ROUND = 60;
    uint256 public constant LEG = 30;
    uint256 public constant GRACE = 45;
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
    }

    struct Snap {
        uint64 t;
        int256 a0; // v3: tickCumulative. v2: reserve0Cumulative
        uint256 a1; // v2: reserve1Cumulative
        int256 b0;
        uint256 b1;
    }

    struct Round {
        uint128 poolA;
        uint128 poolB;
        uint8 stage; // snapshots taken (0..3)
        uint8 result; // 0 pending, 1 A wins, 2 B wins, 3 refund
        int256 scoreA;
        int256 scoreB;
    }

    IERC20 public immutable token;
    address public owner;
    address public treasury;
    uint16 public feeBps = 300;
    uint256 public minStake = 0.1e6;
    uint256 public maxStake = 10e6;
    bool public paused;

    Card[] internal cards;
    mapping(uint256 => Round) public rounds;
    mapping(uint256 => Snap[3]) internal snaps;
    mapping(uint256 => mapping(address => uint256)) public stakeA;
    mapping(uint256 => mapping(address => uint256)) public stakeB;
    mapping(uint256 => mapping(address => bool)) public claimed;
    uint256 public feesOwed;

    event CardAdded(uint256 indexed card, address poolA, address poolB, bytes8 tickA, bytes8 tickB);
    event Backed(uint256 indexed id, address indexed who, uint8 side, uint256 amount);
    event Snapped(uint256 indexed id, uint8 stage, uint64 t);
    event Settled(uint256 indexed id, uint8 result, int256 scoreA, int256 scoreB);
    event Claimed(uint256 indexed id, address indexed who, uint256 amount);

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

    // ------------------------------------------------------------------ ids

    function roundId(uint256 card, uint256 epoch) public pure returns (uint256) {
        return (card << 64) | epoch;
    }

    function epochNow() public view returns (uint256) {
        return block.timestamp / ROUND;
    }

    // ---------------------------------------------------------------- admin

    /// @notice Add a fight card. Each pool must pair the stock with a stablecoin.
    ///         The pool type and token order are detected onchain.
    function addCard(address stockA, address poolA, address stockB, address poolB, bytes8 tickA, bytes8 tickB)
        external
        onlyOwner
        returns (uint256 id)
    {
        Card storage c = cards.push();
        c.a = _side(stockA, poolA);
        c.b = _side(stockB, poolB);
        c.tickA = tickA;
        c.tickB = tickB;
        c.live = true;
        id = cards.length - 1;
        emit CardAdded(id, poolA, poolB, tickA, tickB);
    }

    function setCardLive(uint256 card, bool live) external onlyOwner {
        cards[card].live = live;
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

    /// @param epoch must be the current minute (block.timestamp / 60); a stake that lands late reverts.
    /// @param side 0 backs fighter A, 1 backs fighter B
    function back(uint256 card, uint256 epoch, uint8 side, uint256 amount) external {
        if (paused) revert Paused();
        if (card >= cards.length || !cards[card].live || side > 1 || amount < minStake) revert BadParams();
        if (epoch != epochNow()) revert Closed();
        uint256 id = roundId(card, epoch);
        if (stakeA[id][msg.sender] + stakeB[id][msg.sender] + amount > maxStake) revert OverCap();
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        Round storage r = rounds[id];
        if (side == 0) {
            stakeA[id][msg.sender] += amount;
            r.poolA += uint128(amount);
        } else {
            stakeB[id][msg.sender] += amount;
            r.poolB += uint128(amount);
        }
        emit Backed(id, msg.sender, side, amount);
    }

    function claim(uint256 id) public {
        uint256 amt = claimable(id, msg.sender);
        if (amt == 0) revert Nothing();
        claimed[id][msg.sender] = true;
        if (rounds[id].result == 0) _finish(id, 3, 0, 0); // abandoned round
        if (!token.transfer(msg.sender, amt)) revert TransferFailed();
        emit Claimed(id, msg.sender, amt);
    }

    function claimMany(uint256[] calldata ids) external {
        for (uint256 i; i < ids.length; i++) {
            if (claimable(ids[i], msg.sender) > 0) claim(ids[i]);
        }
    }

    /// @notice 0 pending, 1 A won, 2 B won, 3 refund. A round nobody finished becomes a refund.
    function resultOf(uint256 id) public view returns (uint8) {
        uint8 res = rounds[id].result;
        if (res == 0 && block.timestamp > _lock(id) + 2 * LEG + 3 * GRACE) return 3;
        return res;
    }

    function claimable(uint256 id, address who) public view returns (uint256) {
        uint8 res = resultOf(id);
        if (res == 0 || claimed[id][who]) return 0;
        Round storage r = rounds[id];
        if (res == 3) return stakeA[id][who] + stakeB[id][who];
        uint256 total = uint256(r.poolA) + r.poolB;
        uint256 net = total - (total * feeBps) / 10_000;
        if (res == 1) return r.poolA == 0 ? 0 : (stakeA[id][who] * net) / r.poolA;
        return r.poolB == 0 ? 0 : (stakeB[id][who] * net) / r.poolB;
    }

    // --------------------------------------------------------------- keeper

    /// @notice Permissionless. Advances each round that is due; skips the rest, so a batch never reverts.
    function checkpoint(uint256[] calldata ids) external {
        for (uint256 i; i < ids.length; i++) {
            _checkpoint(ids[i]);
        }
    }

    /// @notice Rounds that `checkpoint` would advance right now.
    function dueRounds() external view returns (uint256[] memory out) {
        uint256 e = epochNow();
        uint256 n = cards.length;
        uint256[] memory tmp = new uint256[](n * 4);
        uint256 k;
        for (uint256 c; c < n; c++) {
            for (uint256 d = 1; d <= 4 && d <= e; d++) {
                uint256 id = roundId(c, e - d);
                if (_due(id)) tmp[k++] = id;
            }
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
        returns (address poolA, uint8 kindA, address poolB, uint8 kindB, bytes8 tickA, bytes8 tickB, bool live)
    {
        Card storage c = cards[card];
        return (c.a.pool, c.a.kind, c.b.pool, c.b.kind, c.tickA, c.tickB, c.live);
    }

    function getSnap(uint256 id, uint256 i) external view returns (Snap memory) {
        return snaps[id][i];
    }

    // ------------------------------------------------------------- internal

    function _lock(uint256 id) internal pure returns (uint256) {
        return ((id & type(uint64).max) + 1) * ROUND;
    }

    function _target(uint256 id, uint8 stage) internal view returns (uint256) {
        return stage == 0 ? _lock(id) : snaps[id][stage - 1].t + LEG;
    }

    function _due(uint256 id) internal view returns (bool) {
        Round storage r = rounds[id];
        if (r.result != 0 || r.stage >= 3 || uint256(r.poolA) + r.poolB == 0) return false;
        return block.timestamp >= _target(id, r.stage);
    }

    function _checkpoint(uint256 id) internal {
        if (!_due(id)) return;
        Round storage r = rounds[id];
        uint8 st = r.stage;
        if (block.timestamp > _target(id, st) + GRACE) return _finish(id, 3, 0, 0); // keeper too late
        if (st == 0 && (r.poolA == 0 || r.poolB == 0)) return _finish(id, 3, 0, 0); // one-sided
        Card storage c = cards[id >> 64];
        (bool okA, int256 a0, uint256 a1) = _read(c.a);
        (bool okB, int256 b0, uint256 b1) = _read(c.b);
        if (!okA || !okB) return _finish(id, 3, 0, 0);
        snaps[id][st] = Snap(uint64(block.timestamp), a0, a1, b0, b1);
        r.stage = st + 1;
        emit Snapped(id, st, uint64(block.timestamp));
        if (st == 2) _settle(id, c);
    }

    function _settle(uint256 id, Card storage c) internal {
        int256 sa = _score(c.a, snaps[id], true);
        int256 sb = _score(c.b, snaps[id], false);
        _finish(id, sa > sb ? 1 : sb > sa ? 2 : 3, sa, sb);
    }

    function _finish(uint256 id, uint8 res, int256 sa, int256 sb) internal {
        Round storage r = rounds[id];
        r.result = res;
        r.scoreA = sa;
        r.scoreB = sb;
        if (res == 1 || res == 2) feesOwed += ((uint256(r.poolA) + r.poolB) * feeBps) / 10_000;
        emit Settled(id, res, sa, sb);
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

    /// @dev Return from leg 1's TWAP to leg 2's TWAP, in units of 1e-12.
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

    function _side(address stock, address pool) internal view returns (Side memory s) {
        s.pool = pool;
        address t0;
        address t1;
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
        t0 = IV3Pool(pool).token0();
        t1 = IV3Pool(pool).token1();
        if (t0 == stock) s.inv = false;
        else if (t1 == stock) s.inv = true;
        else revert BadPool();
    }
}
