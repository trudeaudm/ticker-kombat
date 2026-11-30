// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockSwapper} from "../src/StockSwapper.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {MockSwapPool, GreedyPool} from "../src/MockPools.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
}

contract StockSwapperTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    MockUSDC usdc;
    MockUSDC meta; // stand-in stock token (mintable)
    StockSwapper sw;
    MockSwapPool pool0; // USDC is token0
    MockSwapPool pool1; // USDC is token1
    address alice = address(0xA11CE);

    function setUp() public {
        usdc = new MockUSDC();
        meta = new MockUSDC();
        sw = new StockSwapper(address(usdc));
        pool0 = new MockSwapPool(address(usdc), address(meta), true, 700e6); // $700 a share
        pool1 = new MockSwapPool(address(usdc), address(meta), false, 700e6);
        usdc.mint(alice, 100e6);
        vm.prank(alice);
        usdc.approve(address(sw), type(uint256).max);
    }

    function test_buysStockBothTokenOrders() public {
        vm.prank(alice);
        uint256 out = sw.buy(address(pool0), address(meta), 7e6, 0.0099e8, alice);
        require(out == 0.01e8, "0.01 share");
        vm.prank(alice);
        sw.buy(address(pool1), address(meta), 7e6, 0.0099e8, alice);
        require(meta.balanceOf(alice) == 0.02e8, "two buys");
        require(usdc.balanceOf(alice) == 86e6, "paid 14");
        require(usdc.balanceOf(address(sw)) == 0, "holds nothing");
    }

    function test_slippageReverts() public {
        pool0.setSkim(500); // 5% worse than quoted
        vm.prank(alice);
        vm.expectRevert();
        sw.buy(address(pool0), address(meta), 7e6, 0.0099e8, alice);
        require(usdc.balanceOf(alice) == 100e6, "USDC untouched");
    }

    function test_rejectsWrongPair() public {
        MockUSDC other = new MockUSDC();
        vm.prank(alice);
        vm.expectRevert(StockSwapper.BadPool.selector);
        sw.buy(address(pool0), address(other), 7e6, 0, alice);
    }

    function test_poolCannotTakeMore() public {
        GreedyPool g = new GreedyPool(address(usdc), address(meta));
        vm.prank(alice);
        vm.expectRevert(StockSwapper.TooMuch.selector);
        sw.buy(address(g), address(meta), 7e6, 0, alice);
    }

    function test_callbackOnlyDuringSwap() public {
        vm.expectRevert(StockSwapper.NotActive.selector);
        sw.uniswapV3SwapCallback(1e6, 0, "");
    }
}
