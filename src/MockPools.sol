// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Test doubles for KombatRounds.
contract MockV3Pool {
    address public token0;
    address public token1;
    int256 public tick;
    int256 cum;
    uint256 last;
    uint256 public history; // how far back observe can reach (0 = unlimited)
    uint16 public cardinalityNext = 1;
    uint256[] ts; // tick changes: time, cumulative at that time, tick from then on
    int256[] cs;
    int256[] ks;

    constructor(address t0, address t1, int256 startTick) {
        token0 = t0;
        token1 = t1;
        tick = startTick;
        last = block.timestamp;
        ts.push(block.timestamp);
        cs.push(0);
        ks.push(startTick);
    }

    function setTick(int256 t) external {
        cum += tick * int256(block.timestamp - last);
        last = block.timestamp;
        tick = t;
        ts.push(block.timestamp);
        cs.push(cum);
        ks.push(t);
    }

    function setHistory(uint256 h) external {
        history = h;
    }

    function increaseObservationCardinalityNext(uint16 n) external {
        if (n > cardinalityNext) cardinalityNext = n;
    }

    function observe(uint32[] calldata ago) external view returns (int56[] memory tc, uint160[] memory spl) {
        tc = new int56[](ago.length);
        spl = new uint160[](ago.length);
        for (uint256 i; i < ago.length; i++) {
            require(history == 0 || ago[i] <= history, "OLD");
            uint256 at = block.timestamp - ago[i];
            require(at >= ts[0], "OLD");
            uint256 j = ts.length - 1;
            while (ts[j] > at) j--;
            tc[i] = int56(cs[j] + ks[j] * int256(at - ts[j]));
        }
    }
}

contract MockV2Pool {
    address public token0;
    address public token1;
    uint256 public r0;
    uint256 public r1;
    uint256 c0;
    uint256 c1;
    uint256 last;

    constructor(address t0, address t1, uint256 _r0, uint256 _r1) {
        token0 = t0;
        token1 = t1;
        r0 = _r0;
        r1 = _r1;
        last = block.timestamp;
    }

    function setReserves(uint256 _r0, uint256 _r1) external {
        uint256 dt = block.timestamp - last;
        c0 += r0 * dt;
        c1 += r1 * dt;
        last = block.timestamp;
        r0 = _r0;
        r1 = _r1;
    }

    function currentCumulativePrices() external view returns (uint256, uint256, uint256) {
        uint256 dt = block.timestamp - last;
        return (c0 + r0 * dt, c1 + r1 * dt, block.timestamp);
    }
}

contract BrokenPool {
    address public token0;
    address public token1;
}

interface IMintable {
    function mint(address, uint256) external;
}

interface ISwapCallback {
    function uniswapV3SwapCallback(int256, int256, bytes calldata) external;
}

interface IBal {
    function balanceOf(address) external view returns (uint256);
}

/// Swap double: sells `stock` for USDC at a fixed price (USDC 6 decimals per 1e8 stock units).
contract MockSwapPool {
    address public token0;
    address public token1;
    address public stock;
    address public usdc;
    uint256 public price; // USDC (6 dp) per whole stock (8 dp)
    uint256 public skimBps; // extra slippage to simulate

    constructor(address _usdc, address _stock, bool usdcIsToken0, uint256 _price) {
        usdc = _usdc;
        stock = _stock;
        (token0, token1) = usdcIsToken0 ? (_usdc, _stock) : (_stock, _usdc);
        price = _price;
    }

    function setSkim(uint256 bps) external {
        skimBps = bps;
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data)
        external
        returns (int256 a0, int256 a1)
    {
        uint256 inUsdc = uint256(amountSpecified);
        uint256 out = (inUsdc * 1e8) / price;
        out -= (out * skimBps) / 10_000;
        IMintable(stock).mint(recipient, out);
        bool usdcIs0 = token0 == usdc;
        require(zeroForOne == usdcIs0, "direction");
        (a0, a1) = usdcIs0 ? (int256(inUsdc), -int256(out)) : (-int256(out), int256(inUsdc));
        uint256 b = IBal(usdc).balanceOf(address(this));
        ISwapCallback(msg.sender).uniswapV3SwapCallback(a0, a1, data);
        require(IBal(usdc).balanceOf(address(this)) >= b + inUsdc, "not paid");
    }
}

/// Pool that tries to collect more than it should.
contract GreedyPool {
    address public token0;
    address public token1;

    constructor(address _usdc, address _stock) {
        token0 = _usdc;
        token1 = _stock;
    }

    function swap(address, bool, int256 amountSpecified, uint160, bytes calldata data) external returns (int256, int256) {
        ISwapCallback(msg.sender).uniswapV3SwapCallback(amountSpecified * 2, 0, data);
        return (0, 0);
    }
}
