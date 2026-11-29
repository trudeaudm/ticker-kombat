// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice Chainlink AggregatorV3 subset. Coinbase tokenized-stock feeds on Base are total-return
///         (underlying price x B20 multiplier) with 8 decimals.
interface IFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @title Ticker Kombat arena
/// @notice Two tokenized stocks fight. Players back a side with USDC before the bell.
///         Opening a `koBps` return lead is a knockout (anyone can call `knockout`);
///         otherwise the better total return at `end` wins. Winners split the pool pro rata.
contract KombatArena {
    struct Bout {
        address feedA;
        address feedB;
        uint64 start;
        uint64 end;
        uint16 koBps;
        uint8 result; // 0 pending, 1 A wins, 2 B wins, 3 draw/refund
        bool ko;
        int256 a0;
        int256 b0;
        uint256 poolA;
        uint256 poolB;
        bytes8 tickA; // display tickers, e.g. "NVDA"
        bytes8 tickB;
    }

    IERC20 public immutable token;
    address public owner;
    address public treasury;
    uint16 public feeBps = 300;
    uint256 public maxStale = 3 days;
    uint256 public latestBoutId;
    /// @notice Stake limits in USDC (6 decimals). maxStake caps each player's total per bout,
    ///         keeping exposure small while the code is unaudited.
    uint256 public minStake = 0.1e6;
    uint256 public maxStake = 10e6;
    bool public paused;

    mapping(uint256 => Bout) internal bouts;
    mapping(uint256 => mapping(address => uint256)) public stakeA;
    mapping(uint256 => mapping(address => uint256)) public stakeB;
    mapping(uint256 => mapping(address => bool)) public claimed;

    event BoutCreated(uint256 indexed id, address feedA, address feedB, uint64 start, uint64 end, uint16 koBps);
    event Backed(uint256 indexed id, address indexed who, uint8 side, uint256 amount);
    event Bell(uint256 indexed id, int256 a0, int256 b0);
    event Settled(uint256 indexed id, uint8 result, bool ko, int256 gapWad);
    event Claimed(uint256 indexed id, address indexed who, uint256 amount);

    error NotOwner();
    error BadParams();
    error Closed();
    error NotYet();
    error AlreadySettled();
    error NoKnockout();
    error Nothing();
    error StaleFeed();
    error TransferFailed();
    error OverCap();
    error Paused();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IERC20 _token, address _treasury) {
        token = _token;
        owner = msg.sender;
        treasury = _treasury;
    }

    // ---------------------------------------------------------------- admin

    function createBout(
        address feedA,
        address feedB,
        uint64 start,
        uint64 end,
        uint16 koBps,
        bytes8 tickA,
        bytes8 tickB
    )
        external
        onlyOwner
        returns (uint256 id)
    {
        if (feedA == feedB || start >= end || end <= block.timestamp || koBps == 0) revert BadParams();
        id = ++latestBoutId;
        Bout storage b = bouts[id];
        b.feedA = feedA;
        b.feedB = feedB;
        b.start = start;
        b.end = end;
        b.koBps = koBps;
        b.tickA = tickA;
        b.tickB = tickB;
        emit BoutCreated(id, feedA, feedB, start, end, koBps);
    }

    /// @notice Refund everyone, e.g. if the market was closed or a feed paused.
    function cancel(uint256 id) external onlyOwner {
        Bout storage b = bouts[id];
        if (b.result != 0) revert AlreadySettled();
        b.result = 3;
        emit Settled(id, 3, false, 0);
    }

    function setFee(uint16 bps, address _treasury) external onlyOwner {
        if (bps > 1000) revert BadParams();
        feeBps = bps;
        treasury = _treasury;
    }

    function setStakeLimits(uint256 min, uint256 max) external onlyOwner {
        if (min == 0 || min > max) revert BadParams();
        minStake = min;
        maxStake = max;
    }

    function getBout(uint256 id) external view returns (Bout memory) {
        return bouts[id];
    }

    /// @notice Stops new stakes. Settling, refunds and claims keep working.
    function setPaused(bool p) external onlyOwner {
        paused = p;
    }

    function setMaxStale(uint256 s) external onlyOwner {
        maxStale = s;
    }

    function transferOwnership(address n) external onlyOwner {
        owner = n;
    }

    // ---------------------------------------------------------------- players

    /// @param side 0 backs fighter A, 1 backs fighter B
    function back(uint256 id, uint8 side, uint256 amount) external {
        Bout storage b = bouts[id];
        if (b.end == 0 || side > 1 || amount < minStake) revert BadParams();
        if (paused) revert Paused();
        if (block.timestamp >= b.start || b.result != 0) revert Closed();
        if (stakeA[id][msg.sender] + stakeB[id][msg.sender] + amount > maxStake) revert OverCap();
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        if (side == 0) {
            b.poolA += amount;
            stakeA[id][msg.sender] += amount;
        } else {
            b.poolB += amount;
            stakeB[id][msg.sender] += amount;
        }
        emit Backed(id, msg.sender, side, amount);
    }

    // ---------------------------------------------------------------- keepers (permissionless)

    /// @notice Ring the opening bell: snapshot both prices. Callable by anyone once `start` passes.
    function bell(uint256 id) public {
        Bout storage b = bouts[id];
        if (b.end == 0) revert BadParams();
        if (block.timestamp < b.start) revert NotYet();
        if (b.a0 != 0 || b.result != 0) revert Closed();
        b.a0 = _price(b.feedA);
        b.b0 = _price(b.feedB);
        emit Bell(id, b.a0, b.b0);
    }

    /// @notice Current return gap, A minus B, in WAD (1e18 = 100%).
    function gap(uint256 id) public view returns (int256) {
        Bout storage b = bouts[id];
        if (b.a0 == 0) return 0;
        int256 ra = (_price(b.feedA) * 1e18) / b.a0;
        int256 rb = (_price(b.feedB) * 1e18) / b.b0;
        return ra - rb;
    }

    /// @notice End the bout early when one fighter's lead reaches koBps.
    function knockout(uint256 id) external {
        Bout storage b = bouts[id];
        if (b.result != 0) revert AlreadySettled();
        if (b.a0 == 0) revert NotYet();
        if (block.timestamp >= b.end) revert Closed();
        int256 g = gap(id);
        int256 ko = int256(uint256(b.koBps)) * 1e14;
        if (g >= ko) _settle(id, 1, true, g);
        else if (g <= -ko) _settle(id, 2, true, g);
        else revert NoKnockout();
    }

    /// @notice Settle at the final bell on total return.
    function settle(uint256 id) external {
        Bout storage b = bouts[id];
        if (b.result != 0) revert AlreadySettled();
        if (block.timestamp < b.end) revert NotYet();
        if (b.a0 == 0) {
            // nobody rang the bell: refund
            _settle(id, 3, false, 0);
            return;
        }
        int256 g = gap(id);
        _settle(id, g > 0 ? 1 : g < 0 ? 2 : 3, false, g);
    }

    function claim(uint256 id) external {
        Bout storage b = bouts[id];
        if (b.result == 0) revert NotYet();
        if (claimed[id][msg.sender]) revert Nothing();
        uint256 amt = claimable(id, msg.sender);
        if (amt == 0) revert Nothing();
        claimed[id][msg.sender] = true;
        if (!token.transfer(msg.sender, amt)) revert TransferFailed();
        emit Claimed(id, msg.sender, amt);
    }

    function claimable(uint256 id, address who) public view returns (uint256) {
        Bout storage b = bouts[id];
        if (b.result == 0 || claimed[id][who]) return 0;
        if (b.result == 3) return stakeA[id][who] + stakeB[id][who];
        uint256 total = b.poolA + b.poolB;
        uint256 net = total - (total * feeBps) / 10_000;
        if (b.result == 1) return b.poolA == 0 ? 0 : (stakeA[id][who] * net) / b.poolA;
        return b.poolB == 0 ? 0 : (stakeB[id][who] * net) / b.poolB;
    }

    // ---------------------------------------------------------------- internal

    function _settle(uint256 id, uint8 result, bool ko, int256 g) internal {
        Bout storage b = bouts[id];
        // one-sided pool: nobody to pay from, so refund
        if (result != 3 && (b.poolA == 0 || b.poolB == 0)) result = 3;
        b.result = result;
        b.ko = ko;
        if (result != 3) {
            uint256 fee = ((b.poolA + b.poolB) * feeBps) / 10_000;
            if (fee > 0 && !token.transfer(treasury, fee)) revert TransferFailed();
        }
        emit Settled(id, result, ko, g);
    }

    function _price(address feed) internal view returns (int256 p) {
        (, int256 ans,, uint256 updatedAt,) = IFeed(feed).latestRoundData();
        if (ans <= 0 || block.timestamp - updatedAt > maxStale) revert StaleFeed();
        return ans;
    }
}
