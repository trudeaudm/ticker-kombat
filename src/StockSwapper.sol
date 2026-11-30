// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice Uniswap v3 / Aerodrome Slipstream pool swap subset (both call `uniswapV3SwapCallback`).
interface ISwapPool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

/// @title Stock rewards
/// @notice Turns USDC winnings into the winning tokenized stock, straight through that stock's
///         stock/USDC pool on Base. Stateless and ownerless: it never holds funds. The caller
///         approves USDC, calls `buy`, and the stock lands in `to`. `minOut` protects against
///         slippage; if the swap can't meet it, the whole call reverts and the USDC stays put.
contract StockSwapper {
    address public immutable usdc;
    uint160 constant MIN_SQRT_RATIO = 4295128739;
    uint160 constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    address private active; // pool we are swapping in right now
    address private payer;
    uint256 private maxIn;

    event Bought(address indexed buyer, address indexed stock, address pool, uint256 usdcIn, uint256 stockOut, address to);

    error BadPool();
    error Slippage(uint256 got, uint256 min);
    error NotActive();
    error TooMuch();
    error PayFailed();

    constructor(address _usdc) {
        usdc = _usdc;
    }

    function buy(address pool, address stock, uint256 usdcIn, uint256 minOut, address to) external returns (uint256 out) {
        address t0 = ISwapPool(pool).token0();
        address t1 = ISwapPool(pool).token1();
        if (!((t0 == usdc && t1 == stock) || (t1 == usdc && t0 == stock))) revert BadPool();
        if (active != address(0)) revert NotActive();
        bool zeroForOne = t0 == usdc; // paying in token0 (USDC)
        uint256 before = IERC20Min(stock).balanceOf(to);
        active = pool;
        payer = msg.sender;
        maxIn = usdcIn;
        ISwapPool(pool).swap(to, zeroForOne, int256(usdcIn), zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, "");
        active = address(0);
        payer = address(0);
        maxIn = 0;
        out = IERC20Min(stock).balanceOf(to) - before;
        if (out < minOut) revert Slippage(out, minOut);
        emit Bought(msg.sender, stock, pool, usdcIn, out, to);
    }

    /// @dev Only the pool we called can collect, and never more USDC than the buyer offered.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (msg.sender != active) revert NotActive();
        uint256 owed = uint256(amount0Delta > 0 ? amount0Delta : amount1Delta);
        if (owed > maxIn) revert TooMuch();
        if (!IERC20Min(usdc).transferFrom(payer, msg.sender, owed)) revert PayFailed();
    }
}
