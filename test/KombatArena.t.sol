// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {KombatArena, IERC20} from "../src/KombatArena.sol";
import {MockFeed} from "../src/MockFeed.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
}

/// Dependency-free Foundry tests (no forge-std needed).
contract KombatArenaTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    MockUSDC usdc;
    MockFeed nvda;
    MockFeed tsla;
    KombatArena arena;
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA201);
    address treasury = address(0x7EA);
    uint256 id;

    function setUp() public {
        vm.warp(1_000_000);
        usdc = new MockUSDC();
        nvda = new MockFeed("NVDAc / USD", 182_40000000);
        tsla = new MockFeed("TSLAc / USD", 409_70000000);
        arena = new KombatArena(IERC20(address(usdc)), treasury);
        arena.setStakeLimits(0.1e6, 1000e6);
        id = arena.createBout(address(nvda), address(tsla), 1_000_100, 1_003_700, 200, "NVDA", "TSLA");
        for (uint256 i; i < 3; i++) {
            address u = [alice, bob, carol][i];
            usdc.mint(u, 1000e6);
            vm.prank(u);
            usdc.approve(address(arena), type(uint256).max);
        }
        vm.prank(alice);
        arena.back(id, 0, 100e6); // NVDA
        vm.prank(carol);
        arena.back(id, 0, 300e6); // NVDA
        vm.prank(bob);
        arena.back(id, 1, 600e6); // TSLA
    }

    function _eq(uint256 a, uint256 b, string memory m) internal pure {
        require(a == b, m);
    }

    function test_bettingClosesAtBell() public {
        vm.warp(1_000_100);
        vm.prank(alice);
        vm.expectRevert(KombatArena.Closed.selector);
        arena.back(id, 0, 1e6);
    }

    function test_knockoutPaysWinnersProRata() public {
        vm.warp(1_000_100);
        arena.bell(id);
        vm.warp(1_000_200);
        nvda.set(186_10000000); // +2.03%
        arena.knockout(id);
        KombatArena.Bout memory bt = arena.getBout(id);
        (uint8 result, bool ko) = (bt.result, bt.ko);
        _eq(result, 1, "A should win");
        require(ko, "should be KO");
        // pool 1000, fee 3% = 30, net 970; alice 100/400, carol 300/400
        _eq(arena.claimable(id, alice), 242_500000, "alice");
        _eq(arena.claimable(id, carol), 727_500000, "carol");
        _eq(arena.claimable(id, bob), 0, "bob");
        _eq(usdc.balanceOf(treasury), 30e6, "fee");
        vm.prank(alice);
        arena.claim(id);
        _eq(usdc.balanceOf(alice), 900e6 + 242_500000, "alice paid");
    }

    function test_noKnockoutBelowThreshold() public {
        vm.warp(1_000_100);
        arena.bell(id);
        nvda.set(184_00000000); // +0.88%
        vm.expectRevert(KombatArena.NoKnockout.selector);
        arena.knockout(id);
    }

    function test_decisionAtFinalBell() public {
        vm.warp(1_000_100);
        arena.bell(id);
        vm.warp(1_003_700);
        tsla.set(412_00000000); // TSLA +0.56%, NVDA flat
        arena.settle(id);
        KombatArena.Bout memory bt = arena.getBout(id);
        (uint8 result, bool ko) = (bt.result, bt.ko);
        _eq(result, 2, "B should win");
        require(!ko, "decision, not KO");
        _eq(arena.claimable(id, bob), 970e6, "bob takes net pool");
    }

    function test_refundWhenBellNeverRung() public {
        vm.warp(1_003_700);
        arena.settle(id);
        _eq(arena.claimable(id, alice), 100e6, "refund alice");
        _eq(arena.claimable(id, bob), 600e6, "refund bob");
    }

    function test_cannotClaimTwice() public {
        vm.warp(1_003_700);
        arena.settle(id);
        vm.prank(alice);
        arena.claim(id);
        vm.prank(alice);
        vm.expectRevert(KombatArena.Nothing.selector);
        arena.claim(id);
    }

    function test_stakeCapPerPlayer() public {
        arena.setStakeLimits(0.1e6, 150e6);
        vm.prank(alice);
        arena.back(id, 1, 50e6); // alice now has 150 across both sides
        vm.prank(alice);
        vm.expectRevert(KombatArena.OverCap.selector);
        arena.back(id, 0, 1e6);
    }

    function test_pauseBlocksNewStakesButNotRefunds() public {
        arena.setPaused(true);
        vm.prank(alice);
        vm.expectRevert(KombatArena.Paused.selector);
        arena.back(id, 0, 1e6);
        arena.cancel(id);
        vm.prank(alice);
        arena.claim(id);
        _eq(usdc.balanceOf(alice), 1000e6, "alice refunded");
    }

    function test_minStake() public {
        vm.prank(alice);
        vm.expectRevert(KombatArena.BadParams.selector);
        arena.back(id, 0, 0.09e6);
    }

    function test_defaultLimitsMatchLaunchPlan() public {
        KombatArena fresh = new KombatArena(IERC20(address(usdc)), treasury);
        _eq(fresh.minStake(), 0.1e6, "min $0.10");
        _eq(fresh.maxStake(), 10e6, "max $10");
    }

    function test_tickersStored() public view {
        KombatArena.Bout memory bt = arena.getBout(id);
        require(bt.tickA == bytes8("NVDA") && bt.tickB == bytes8("TSLA"), "tickers");
    }
}
