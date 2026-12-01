// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./KombatArena.sol";

/// @notice Uniswap v3 / Aerodrome Slipstream (concentrated liquidity) oracle subset.
interface IMarathonV3Pool {
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
    function token0() external view returns (address);
    function token1() external view returns (address);
}

/// @notice Aerodrome / Velodrome v2 pool oracle subset. Cumulatives include the current second.
interface IMarathonV2Pool {
    function currentCumulativePrices() external view returns (uint256 reserve0Cumulative, uint256 reserve1Cumulative, uint256 blockTimestamp);
}

/// @title Ticker Kombat Marathon
/// @notice Two tokenized stocks race on their Base pools. Players can back a runner before the start
///         and all through the race, with odds that move as the race evolves.
///
///   A track repeats on a schedule (for example every hour). Race `e` of a track runs from
///   start = e * period + phase to end = start + duration.
///
///   start - preOpen .. start   pre-race betting. Every dollar buys 1 ticket.
///   start .. start + W         no betting. The keeper measures the start price (W-second TWAP).
///   start + W .. end - closeBefore
///                              in-race betting. Tickets per dollar = 0.5 / P(runner wins) x late discount.
///                              P comes from the current lead, the time left and the track's volatility.
///                              The late discount slides from 1.0 to 0.5 across the in-race window.
///   end - W .. end             the keeper measures the finish price (W-second TWAP).
///
///   Higher return from start TWAP to finish TWAP wins. The winning side splits the whole pot minus
///   the fee, pro rata by tickets, so the contract never owes more than it holds.
///
///   The current lead is a TWAP from a "mark" at least MARK seconds old up to the bet's own block,
///   read live from the pools, so a one-block push of a pool barely moves the odds. Marks are taken
///   by the keeper and by bets themselves.
///
///   The start and finish TWAPs always cover their exact scheduled windows, however late the keeper is:
///   each snapshot reads the pool's oracle history (`observe`) at the scheduled second. Only
///   concentrated-liquidity pools (Uniswap v3 / Aerodrome Slipstream) qualify, and each needs enough
///   oracle slots to reach MAX_LATE back (`increaseObservationCardinalityNext`).
///
///   Refunds: one side has no bets at the finish, an exact tie, or a window that can't be read back
///   (the pool's history no longer reaches it, or the keeper is more than MAX_LATE late).
///   A race nobody finishes becomes refundable on its own.
///
///   Payouts: players collect with `claim`. Anyone (in practice the keeper) may also call `claimForMany`,
///   which only ever pays the player's own wallet: refunds at once, winnings once they have sat
///   unclaimed for SWEEP_DELAY (24h), so collecting a win stays the player's moment.
contract KombatMarathon {
    uint256 public constant W = 300; // start and finish TWAP window
    uint256 public constant MARK = 60; // minimum age of the mark used to price a bet
    uint256 public constant MARK_EVERY = 120; // keeper takes a mark this often while betting is open
    uint256 public constant MAX_MARK_AGE = 600; // older than this, in-race betting waits for a fresh mark
    uint256 public constant MAX_LATE = 900; // a window can still be read back (on its own times) this long after it
    uint256 public constant SWEEP_DELAY = 24 hours; // winnings unclaimed this long may be sent by claimForMany
    uint256 public constant P_MIN = 50_000; // win chance clamp, 1e6 = 100%
    uint256 public constant P_MAX = 950_000;
    uint256 public constant LATE_FLOOR = 500_000; // tickets at the betting cutoff are worth half
    uint256 constant ONE = 1e12; // returns are in units of 1e-12
    uint256 constant E6 = 1e6;

    struct Side {
        address pool;
        uint8 kind; // 1 = v3 / Slipstream, 2 = Aerodrome v2
        bool inv; // stock is token1, so the pool's price must be inverted
    }

    struct Track {
        Side a;
        Side b;
        bytes8 tickA;
        bytes8 tickB;
        uint32 period;
        uint32 phase;
        uint32 duration;
        uint32 preOpen;
        uint32 closeBefore;
        uint64 sigma; // the pair's 1-minute volatility of (return A - return B), in 1e-12 units
        bool live;
    }

    struct Obs {
        uint64 t;
        int256 a0; // v3: tickCumulative. v2: reserve0Cumulative
        uint256 a1; // v2: reserve1Cumulative
        int256 b0;
        uint256 b1;
    }

    struct Race {
        uint64 start;
        uint64 end;
        uint64 close;
        uint64 sigma;
        uint8 stage; // 0 waiting, 1 start pending, 2 running, 3 finish pending, 4 done
        uint8 result; // 0 pending, 1 A wins, 2 B wins, 3 refund
        uint128 stakeA;
        uint128 stakeB;
        uint128 ticketsA;
        uint128 ticketsB;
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

    Track[] internal tracks;
    mapping(uint256 => Race) public races;
    mapping(uint256 => Obs[4]) internal snaps; // start0, start1, finish0, finish1
    mapping(uint256 => Obs[2]) internal marks; // older, newer
    mapping(uint256 => mapping(address => uint256[4])) internal bets; // stakeA, stakeB, ticketsA, ticketsB
    mapping(uint256 => mapping(address => bool)) public claimed;
    mapping(uint256 => uint64) public settledAt;
    uint256 public feesOwed;

    event TrackAdded(uint256 indexed track, address poolA, address poolB, bytes8 tickA, bytes8 tickB);
    event Rescheduled(uint256 indexed oldTrack, uint256 indexed newTrack);
    event Backed(uint256 indexed id, address indexed who, uint8 side, uint256 amount, uint256 tickets);
    event Snapped(uint256 indexed id, uint8 stage, uint64 t);
    event Marked(uint256 indexed id, uint64 t);
    event Settled(uint256 indexed id, uint8 result, int256 scoreA, int256 scoreB);
    event Claimed(uint256 indexed id, address indexed who, uint256 amount);
    event DeliveryFailed(uint256 indexed id, address indexed who, uint256 amount);

    error NotOwner();
    error BadParams();
    error BadPool();
    error Closed();
    error Paused();
    error OverCap();
    error Stale();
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

    function raceId(uint256 track, uint256 epoch) public pure returns (uint256) {
        return (track << 64) | epoch;
    }

    /// @notice Start and end of race `epoch` on `track`, from the race itself once it exists.
    function raceTimes(uint256 id) public view returns (uint256 start, uint256 end, uint256 close) {
        Race storage r = races[id];
        if (r.start != 0) return (r.start, r.end, r.close);
        Track storage t = tracks[id >> 64];
        start = (id & type(uint64).max) * t.period + t.phase;
        end = start + t.duration;
        close = end - t.closeBefore;
    }

    // ---------------------------------------------------------------- admin

    /// @notice Add a race track. Each pool must pair its stock with a stablecoin. The pool type and
    ///         token order are detected onchain. Pools can't be changed later; add a new track instead.
    function addTrack(
        address stockA,
        address poolA,
        address stockB,
        address poolB,
        bytes8 tickA,
        bytes8 tickB,
        uint32 period,
        uint32 phase,
        uint32 duration,
        uint32 preOpen,
        uint32 closeBefore,
        uint64 sigma
    ) external onlyOwner returns (uint256 id) {
        _checkTiming(period, phase, duration, preOpen, closeBefore, sigma);
        Track storage t = tracks.push();
        t.a = _side(stockA, poolA);
        t.b = _side(stockB, poolB);
        t.tickA = tickA;
        t.tickB = tickB;
        t.period = period;
        t.phase = phase;
        t.duration = duration;
        t.preOpen = preOpen;
        t.closeBefore = closeBefore;
        t.sigma = sigma;
        t.live = true;
        id = tracks.length - 1;
        emit TrackAdded(id, poolA, poolB, tickA, tickB);
    }

    /// @notice Run the same two pools on a new schedule alongside the existing one (e.g. hourly and daily).
    ///         Copies the track's pools, tickers and volatility.
    function addSchedule(uint256 track, uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore)
        external
        onlyOwner
        returns (uint256)
    {
        return _clone(track, period, phase, duration, preOpen, closeBefore);
    }

    /// @notice Change a track's race length. Races that already opened (took a bet or a start snapshot)
    ///         finish on their old times. The old schedule stops opening new races, and the new one
    ///         continues as a new track id, which is returned.
    function reschedule(uint256 track, uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore)
        external
        onlyOwner
        returns (uint256 id)
    {
        id = _clone(track, period, phase, duration, preOpen, closeBefore);
        tracks[track].live = false;
        emit Rescheduled(track, id);
    }

    function _clone(uint256 track, uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore)
        internal
        returns (uint256 id)
    {
        Track storage o = tracks[track];
        _checkTiming(period, phase, duration, preOpen, closeBefore, o.sigma);
        Track storage t = tracks.push();
        t.a = o.a;
        t.b = o.b;
        t.tickA = o.tickA;
        t.tickB = o.tickB;
        t.period = period;
        t.phase = phase;
        t.duration = duration;
        t.preOpen = preOpen;
        t.closeBefore = closeBefore;
        t.sigma = o.sigma;
        t.live = true;
        id = tracks.length - 1;
        emit TrackAdded(id, t.a.pool, t.b.pool, t.tickA, t.tickB);
    }

    /// @notice Changes volatility for races that haven't started taking bets yet.
    function setSigma(uint256 track, uint64 sigma) external onlyOwner {
        if (sigma == 0) revert BadParams();
        tracks[track].sigma = sigma;
    }

    function setTrackLive(uint256 track, bool live) external onlyOwner {
        tracks[track].live = live;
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

    /// @param side 0 backs runner A, 1 backs runner B
    /// @param minTickets reverts if the bet would buy fewer tickets (the odds moved against you)
    function back(uint256 track, uint256 epoch, uint8 side, uint256 amount, uint256 minTickets) external {
        if (paused) revert Paused();
        if (track >= tracks.length || side > 1 || amount < minStake) revert BadParams();
        uint256 id = raceId(track, epoch);
        Race storage r = races[id];
        if (r.start == 0) {
            if (!tracks[track].live) revert Closed();
            _init(id);
        }
        _checkpoint(id); // bets help keep the race moving
        uint256 weight = _weight(id, side, true);
        uint256 tickets = (amount * weight) / E6;
        if (tickets == 0 || tickets < minTickets) revert Closed();

        uint256[4] storage b = bets[id][msg.sender];
        if (b[0] + b[1] + amount > maxStake) revert OverCap();
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        b[side] += amount;
        b[2 + side] += tickets;
        if (side == 0) {
            r.stakeA += uint128(amount);
            r.ticketsA += uint128(tickets);
        } else {
            r.stakeB += uint128(amount);
            r.ticketsB += uint128(tickets);
        }
        emit Backed(id, msg.sender, side, amount, tickets);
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
    ///         from race `ids[i]`, always to that player's own wallet. Anything not payable yet is skipped, and so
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
        if (races[id].result == 0) _finish(id, 3, 0, 0); // abandoned race
    }

    /// @notice 0 pending, 1 A won, 2 B won, 3 refund. A race nobody finished becomes a refund.
    function resultOf(uint256 id) public view returns (uint8) {
        Race storage r = races[id];
        if (r.result == 0 && r.start != 0 && block.timestamp > uint256(r.end) + MAX_LATE + 60) return 3;
        return r.result;
    }

    function claimable(uint256 id, address who) public view returns (uint256) {
        uint8 res = resultOf(id);
        if (res == 0 || claimed[id][who]) return 0;
        Race storage r = races[id];
        uint256[4] storage b = bets[id][who];
        if (res == 3) return b[0] + b[1];
        uint256 total = uint256(r.stakeA) + r.stakeB;
        uint256 net = total - (total * feeBps) / 10_000;
        if (res == 1) return r.ticketsA == 0 ? 0 : (b[2] * net) / r.ticketsA;
        return r.ticketsB == 0 ? 0 : (b[3] * net) / r.ticketsB;
    }

    function betOf(uint256 id, address who)
        external
        view
        returns (uint256 stakeA, uint256 stakeB, uint256 ticketsA, uint256 ticketsB)
    {
        uint256[4] storage b = bets[id][who];
        return (b[0], b[1], b[2], b[3]);
    }

    // ------------------------------------------------------------------ odds

    /// @notice What a bet placed now would get. `open` is false when betting is closed.
    /// @return open whether the bet would be accepted now (ignoring stake limits)
    /// @return tickets tickets bought by `amount`
    /// @return pA runner A's win chance used for pricing, 1e6 = 100%
    /// @return lead return of A minus return of B since the start TWAP, 1e-12 units
    function quote(uint256 id, uint8 side, uint256 amount)
        external
        view
        returns (bool open, uint256 tickets, uint256 pA, int256 lead)
    {
        if (paused || side > 1 || !_openNow(id)) return (false, 0, 0, 0);
        if (block.timestamp < races[id].start || races[id].start == 0 && block.timestamp < _startOf(id)) {
            return (true, amount, E6 / 2, 0);
        }
        bool ok;
        (ok, pA, lead) = _odds(id);
        if (!ok) return (false, 0, pA, lead);
        tickets = (amount * _price(id, side == 0 ? pA : E6 - pA)) / E6;
        open = tickets > 0;
    }

    /// @notice Each runner's return since the start TWAP, using the latest mark. 1e-12 units.
    function standing(uint256 id) external view returns (bool ok, int256 retA, int256 retB) {
        Race storage r = races[id];
        if (r.stage < 2) return (false, 0, 0);
        Obs memory ref = _ref(id);
        return _rets(id, ref);
    }

    // --------------------------------------------------------------- keeper

    /// @notice Permissionless. Advances each race that is due; skips the rest, so a batch never reverts.
    function checkpoint(uint256[] calldata ids) external {
        for (uint256 i; i < ids.length; i++) {
            uint256 id = ids[i];
            if (id >> 64 >= tracks.length) continue;
            if (races[id].start == 0) {
                if (!tracks[id >> 64].live) continue;
                _init(id);
            }
            _checkpoint(id);
        }
    }

    /// @notice Races that `checkpoint` would advance right now.
    function dueRaces() external view returns (uint256[] memory out) {
        uint256 n = tracks.length;
        uint256[] memory tmp = new uint256[](n * 4);
        uint256 k;
        for (uint256 c; c < n; c++) {
            Track storage t = tracks[c];
            if (block.timestamp < t.phase) continue;
            uint256 e = (block.timestamp - t.phase) / t.period;
            for (uint256 d; d < 4 && d <= e; d++) {
                uint256 id = raceId(c, e - d);
                if (_due(id)) tmp[k++] = id;
            }
        }
        out = new uint256[](k);
        for (uint256 i; i < k; i++) {
            out[i] = tmp[i];
        }
    }

    // ---------------------------------------------------------------- views

    function trackCount() external view returns (uint256) {
        return tracks.length;
    }

    function getTrack(uint256 track)
        external
        view
        returns (
            address poolA,
            address poolB,
            bytes8 tickA,
            bytes8 tickB,
            uint32 period,
            uint32 phase,
            uint32 duration,
            uint32 preOpen,
            uint32 closeBefore,
            uint64 sigma,
            bool live
        )
    {
        Track storage t = tracks[track];
        return (t.a.pool, t.b.pool, t.tickA, t.tickB, t.period, t.phase, t.duration, t.preOpen, t.closeBefore, t.sigma, t.live);
    }

    function getSnap(uint256 id, uint256 i) external view returns (Obs memory) {
        return snaps[id][i];
    }

    function getMarks(uint256 id) external view returns (Obs memory older, Obs memory newer) {
        return (marks[id][0], marks[id][1]);
    }

    // ------------------------------------------------------------- internal

    function _checkTiming(uint32 period, uint32 phase, uint32 duration, uint32 preOpen, uint32 closeBefore, uint64 sigma)
        internal
        pure
    {
        if (period == 0 || phase >= period || sigma == 0) revert BadParams();
        // finish window can't start before betting closes, and in-race betting needs at least 5 minutes
        if (closeBefore < W || uint256(duration) < W + uint256(closeBefore) + 300) revert BadParams();
        // races on one track never overlap (the keeper and the page look back a few periods only)
        if (duration > period || preOpen > 7 days) revert BadParams();
    }

    function _init(uint256 id) internal {
        Track storage t = tracks[id >> 64];
        (uint256 start, uint256 end, uint256 close) = raceTimes(id);
        Race storage r = races[id];
        r.start = uint64(start);
        r.end = uint64(end);
        r.close = uint64(close);
        r.sigma = t.sigma;
    }

    /// @dev Tickets per unit staked, 1e6 = 1 ticket per dollar. Reverts when betting is closed.
    function _weight(uint256 id, uint8 side, bool roll) internal returns (uint256) {
        Race storage r = races[id];
        uint256 now_ = block.timestamp;
        if (r.result != 0) revert Closed();
        if (now_ < r.start) {
            if (now_ + tracks[id >> 64].preOpen < r.start) revert Closed();
            return E6;
        }
        if (now_ >= r.close || r.stage < 2) revert Closed();
        (bool ok, uint256 pA,) = _odds(id);
        if (!ok) revert Stale();
        if (roll) _mark(id);
        return _price(id, side == 0 ? pA : E6 - pA);
    }

    function _startOf(uint256 id) internal view returns (uint256 start) {
        (start,,) = raceTimes(id);
    }

    /// @dev Whether betting on race `id` is open right now (pre-race window or in-race window).
    function _openNow(uint256 id) internal view returns (bool) {
        if (id >> 64 >= tracks.length) return false;
        Race storage r = races[id];
        if (r.result != 0) return false;
        Track storage t = tracks[id >> 64];
        (uint256 start,, uint256 close) = raceTimes(id);
        if (r.start == 0 && !t.live) return false;
        if (block.timestamp < start) return block.timestamp + t.preOpen >= start;
        return r.stage >= 2 && block.timestamp < close;
    }

    /// @dev Tickets per dollar for a runner with win chance p: 0.5 / p, times the late discount.
    function _price(uint256 id, uint256 p) internal view returns (uint256) {
        return ((E6 / 2) * _late(id)) / p;
    }

    /// @dev Late discount, 1e6 at the start of in-race betting sliding to LATE_FLOOR at the cutoff.
    function _late(uint256 id) internal view returns (uint256) {
        Race storage r = races[id];
        uint256 open = snaps[id][1].t;
        uint256 span = r.close > open ? r.close - open : 1;
        uint256 gone = block.timestamp > open ? block.timestamp - open : 0;
        if (gone > span) gone = span;
        return E6 - ((E6 - LATE_FLOOR) * gone) / span;
    }

    /// @dev Runner A's win chance from the current lead, time left and volatility.
    function _odds(uint256 id) internal view returns (bool ok, uint256 pA, int256 lead) {
        Race storage r = races[id];
        Obs memory ref = _ref(id);
        if (block.timestamp - ref.t > MAX_MARK_AGE) return (false, E6 / 2, 0);
        int256 ra;
        int256 rb;
        (ok, ra, rb) = _rets(id, ref);
        if (!ok) return (false, E6 / 2, 0);
        lead = ra - rb;
        uint256 rem = r.end > block.timestamp ? r.end - block.timestamp : 1;
        // sd of the remaining move = sigma x sqrt(minutes left)
        uint256 sd = (uint256(r.sigma) * _sqrt((rem * 1e12) / 60)) / E6;
        if (sd == 0) sd = 1;
        uint256 absLead = lead >= 0 ? uint256(lead) : uint256(-lead);
        uint256 z = (absLead * E6) / sd; // 1e6 scale
        uint256 p = _phi(z);
        pA = lead >= 0 ? p : E6 - p;
        if (pA < P_MIN) pA = P_MIN;
        if (pA > P_MAX) pA = P_MAX;
    }

    /// @dev Newest mark at least MARK seconds old.
    function _ref(uint256 id) internal view returns (Obs memory) {
        Obs storage m1 = marks[id][1];
        if (block.timestamp - m1.t >= MARK) return m1;
        return marks[id][0];
    }

    function _mark(uint256 id) internal {
        Obs storage m1 = marks[id][1];
        if (block.timestamp - m1.t < MARK) return;
        (bool ok, Obs memory now_) = _obs(id);
        if (!ok) return;
        marks[id][0] = m1;
        marks[id][1] = now_;
        emit Marked(id, now_.t);
    }

    /// @dev Each runner's return from the start TWAP to the TWAP over [ref, now].
    function _rets(uint256 id, Obs memory ref) internal view returns (bool, int256, int256) {
        (bool ok, Obs memory now_) = _obs(id);
        if (!ok || now_.t <= ref.t) return (false, 0, 0);
        Track storage t = tracks[id >> 64];
        Obs[4] storage s = snaps[id];
        int256 ra = _ret(t.a, _lvl(t.a, true, s[0], s[1]), _lvl(t.a, true, ref, now_));
        int256 rb = _ret(t.b, _lvl(t.b, false, s[0], s[1]), _lvl(t.b, false, ref, now_));
        return (true, ra, rb);
    }

    function _target(uint256 id, uint8 stage) internal view returns (uint256) {
        Race storage r = races[id];
        if (stage == 0) return r.start;
        if (stage == 1) return uint256(r.start) + W;
        if (stage == 2) return r.end - W;
        return r.end;
    }

    function _due(uint256 id) internal view returns (bool) {
        Race storage r = races[id];
        uint8 st = r.stage;
        if (r.result != 0 || st >= 4) return false;
        if (r.start == 0) {
            if (!tracks[id >> 64].live) return false;
            (uint256 start,,) = raceTimes(id);
            return block.timestamp >= start && block.timestamp <= start + W + MAX_LATE;
        }
        if (block.timestamp >= _target(id, st)) {
            // finish snapshots only matter when someone has bet
            return st < 2 || uint256(r.stakeA) + r.stakeB > 0;
        }
        // keep the live odds fresh while betting is open
        return st == 2 && block.timestamp < r.close && block.timestamp - marks[id][1].t >= MARK_EVERY;
    }

    /// @dev Takes every snapshot that is due, each at its own scheduled second, then marks if betting is open.
    function _checkpoint(uint256 id) internal {
        while (_due(id) && races[id].stage < 4) {
            if (!_step(id)) return;
        }
    }

    /// @dev One snapshot (or a mark). Returns false when there is nothing more to do now.
    function _step(uint256 id) internal returns (bool) {
        Race storage r = races[id];
        uint8 st = r.stage;
        uint256 target = _target(id, st);
        if (block.timestamp < target) {
            _mark(id);
            return false;
        }
        if (block.timestamp > target + MAX_LATE) {
            _finish(id, 3, 0, 0); // too late to read the window back
            return false;
        }
        (bool ok, Obs memory o) = _obsAt(id, target);
        if (!ok) {
            _finish(id, 3, 0, 0); // the pool's history no longer reaches the window
            return false;
        }
        snaps[id][st] = o;
        r.stage = st + 1;
        emit Snapped(id, st, o.t);
        if (st == 1) {
            marks[id][0] = o;
            marks[id][1] = o;
        } else if (st == 2 && (r.stakeA == 0 || r.stakeB == 0)) {
            _finish(id, 3, 0, 0); // one-sided, nothing left to race for
            return false;
        } else if (st == 3) {
            Track storage t = tracks[id >> 64];
            Obs[4] storage s = snaps[id];
            int256 sa = _ret(t.a, _lvl(t.a, true, s[0], s[1]), _lvl(t.a, true, s[2], s[3]));
            int256 sb = _ret(t.b, _lvl(t.b, false, s[0], s[1]), _lvl(t.b, false, s[2], s[3]));
            _finish(id, sa > sb ? 1 : sb > sa ? 2 : 3, sa, sb);
            return false;
        }
        return true;
    }

    function _finish(uint256 id, uint8 res, int256 sa, int256 sb) internal {
        Race storage r = races[id];
        r.result = res;
        r.stage = 4;
        settledAt[id] = uint64(block.timestamp);
        r.scoreA = sa;
        r.scoreB = sb;
        if (res == 1 || res == 2) feesOwed += ((uint256(r.stakeA) + r.stakeB) * feeBps) / 10_000;
        emit Settled(id, res, sa, sb);
    }

    function _obs(uint256 id) internal view returns (bool, Obs memory o) {
        return _obsAt(id, block.timestamp);
    }

    /// @dev Both pools' accumulators as they were at time `at` (<= now).
    function _obsAt(uint256 id, uint256 at) internal view returns (bool, Obs memory o) {
        Track storage t = tracks[id >> 64];
        bool okA;
        bool okB;
        uint32 ago = uint32(block.timestamp - at);
        (okA, o.a0, o.a1) = _read(t.a, ago);
        (okB, o.b0, o.b1) = _read(t.b, ago);
        o.t = uint64(at);
        return (okA && okB, o);
    }

    function _read(Side storage s, uint32 secsAgo) internal view returns (bool ok, int256 x, uint256 y) {
        if (s.kind == 1) {
            uint32[] memory ago = new uint32[](1);
            ago[0] = secsAgo;
            try IMarathonV3Pool(s.pool).observe(ago) returns (int56[] memory tc, uint160[] memory) {
                return (true, int256(tc[0]), 0);
            } catch {
                return (false, 0, 0);
            }
        }
        if (secsAgo != 0) return (false, 0, 0); // v2 pools can't be read at a past time
        try IMarathonV2Pool(s.pool).currentCumulativePrices() returns (uint256 r0, uint256 r1, uint256) {
            return (true, int256(r0), r1);
        } catch {
            return (false, 0, 0);
        }
    }

    /// @dev Price level over [x, y]. v3: average tick x 1e6. v2: stock price in stablecoin x 1e18.
    function _lvl(Side storage s, bool isA, Obs memory x, Obs memory y) internal view returns (int256) {
        uint256 dt = y.t > x.t ? y.t - x.t : 1;
        int256 c0 = isA ? x.a0 : x.b0;
        int256 c1 = isA ? y.a0 : y.b0;
        if (s.kind == 1) return ((c1 - c0) * 1e6) / int256(dt);
        uint256 r0 = uint256(c1 - c0);
        uint256 r1 = isA ? y.a1 - x.a1 : y.b1 - x.b1;
        if (r0 == 0 || r1 == 0) return 0;
        return int256(s.inv ? (r0 * 1e18) / r1 : (r1 * 1e18) / r0);
    }

    /// @dev Return from level l0 to level l1, in 1e-12 units.
    function _ret(Side storage s, int256 l0, int256 l1) internal view returns (int256) {
        if (s.kind == 1) {
            // one tick is a 1e-4 move, so 1e-6 tick = 100 units
            int256 d = (l1 - l0) * 100;
            return s.inv ? -d : d;
        }
        if (l0 <= 0 || l1 <= 0) return 0;
        return int256((uint256(l1) * ONE) / uint256(l0)) - int256(ONE);
    }

    /// @dev Standard normal CDF for z >= 0 (1e6 scale), linear between 0.1 steps. Past 1.7 the clamp applies.
    function _phi(uint256 z) internal pure returns (uint256) {
        uint24[18] memory t = [
            uint24(500000), 539828, 579260, 617911, 655422, 691462, 725747, 758036, 788145,
            815940, 841345, 864334, 884930, 903200, 919243, 933193, 945201, 955435
        ];
        uint256 i = z / 100_000;
        if (i >= 17) return t[17];
        uint256 f = z % 100_000;
        return t[i] + ((uint256(t[i + 1]) - t[i]) * f) / 100_000;
    }

    function _sqrt(uint256 x) internal pure returns (uint256 y) {
        if (x == 0) return 0;
        y = x;
        uint256 z = (x + 1) / 2;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
    }

    function _side(address stock, address pool) internal view returns (Side memory s) {
        s.pool = pool;
        uint32[] memory ago = new uint32[](1);
        try IMarathonV3Pool(pool).observe(ago) returns (int56[] memory, uint160[] memory) {
            s.kind = 1;
        } catch {
            revert BadPool(); // only concentrated-liquidity pools can be read at a past time
        }
        address t0 = IMarathonV3Pool(pool).token0();
        address t1 = IMarathonV3Pool(pool).token1();
        if (t0 == stock) s.inv = false;
        else if (t1 == stock) s.inv = true;
        else revert BadPool();
    }
}
