// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Test doubles for KombatRounds.
contract MockV3Pool {
    address public token0;
    address public token1;
    int256 public tick;
    int256 cum;
    uint256 last;

    constructor(address t0, address t1, int256 startTick) {
        token0 = t0;
        token1 = t1;
        tick = startTick;
        last = block.timestamp;
    }

    function setTick(int256 t) external {
        cum += tick * int256(block.timestamp - last);
        last = block.timestamp;
        tick = t;
    }

    function observe(uint32[] calldata ago) external view returns (int56[] memory tc, uint160[] memory spl) {
        require(ago.length == 1 && ago[0] == 0, "only now");
        tc = new int56[](1);
        spl = new uint160[](1);
        tc[0] = int56(cum + tick * int256(block.timestamp - last));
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
