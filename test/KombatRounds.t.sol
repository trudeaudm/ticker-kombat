// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {KombatRounds} from "../src/KombatRounds.sol";
import {IERC20} from "../src/KombatArena.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {MockV3Pool, MockV2Pool, BrokenPool} from "../src/MockPools.sol";

interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
}

contract KombatRoundsTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    MockUSDC usdc;
    KombatRounds kr;
    MockV3Pool nvdaPool; // NVDA is token0
    MockV3Pool tslaPool; // TSLA is token1 (inverted)
    MockV2Pool metaPool; // v2, META is token0
    address constant NVDA = address(0xb201);
    address constant TSLA = address(0xb202);
    address constant META = address(0xb203);
    address constant USD = address(0x05D);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA201);
    address treasury = address(0x7EA);
    uint256 constant T = 6_000_000; // multiple of 60
    uint256 card; // NVDA vs TSLA (v3 vs inverted v3)
    uint256 card2; // NVDA vs META (v3 vs v2)

    function setUp() public {
        vm.warp(T);
        usdc = new MockUSDC();
        kr = new KombatRounds(IERC20(address(usdc)), treasury);
        nvdaPool = new MockV3Pool(NVDA, USD, 1000);
        tslaPool = new MockV3Pool(USD, TSLA, -2000);
        metaPool = new MockV2Pool(META, USD, 1000e8, 700_000e6);
        card = kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA");
        card2 = kr.addCard(NVDA, address(nvdaPool), META, address(metaPool), "NVDA", "META");
        for (uint256 i; i < 3; i++) {
            address u = [alice, bob, carol][i];
            usdc.mint(u, 100e6);
            vm.prank(u);
            usdc.approve(address(kr), type(uint256).max);
        }
    }

    function _eq(uint256 a, uint256 b, string memory m) internal pure {
        require(a == b, m);
    }

    function _bet(address who, uint256 c, uint8 side, uint256 amt) internal {
        uint256 e = kr.epochNow();
        vm.prank(who);
        kr.back(c, e, side, amt);
    }

    function _ids(uint256 id) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = id;
    }

    /// Runs the three snapshots on time, calling `mid` moves between them.
    function _run(uint256 id) internal {
        vm.warp(T + 60);
        kr.checkpoint(_ids(id));
        vm.warp(T + 90);
        kr.checkpoint(_ids(id));
    }

    function _finish(uint256 id) internal {
        vm.warp(T + 120);
        kr.checkpoint(_ids(id));
    }

    function test_detectsPools() public view {
        (, uint8 kA,, uint8 kB,,, bool live) = kr.getCard(card2);
        _eq(kA, 1, "v3");
        _eq(kB, 2, "v2");
        require(live, "live");
    }

    function test_rejectsPoolWithoutStock() public {
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCard(META, address(nvdaPool), TSLA, address(tslaPool), "X", "Y");
        BrokenPool bp = new BrokenPool();
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCard(NVDA, address(bp), TSLA, address(tslaPool), "X", "Y");
    }

    function test_betsOnlyInCurrentMinute() public {
        uint256 e = kr.epochNow();
        vm.warp(T + 60);
        vm.prank(alice);
        vm.expectRevert(KombatRounds.Closed.selector);
        kr.back(card, e, 0, 1e6);
    }

    function test_stakeLimits() public {
        uint256 e = kr.epochNow();
        vm.prank(alice);
        vm.expectRevert(KombatRounds.BadParams.selector);
        kr.back(card, e, 0, 0.05e6);
        _bet(alice, card, 0, 6e6);
        vm.prank(alice);
        vm.expectRevert(KombatRounds.OverCap.selector);
        kr.back(card, e, 1, 5e6);
    }

    function test_v3WinnerPaidProRata() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 2e6);
        _bet(carol, card, 0, 6e6);
        _bet(bob, card, 1, 10e6);
        _run(id);
        nvdaPool.setTick(1010); // NVDA +10 ticks
        tslaPool.setTick(-1995); // TSLA is token1: tick up 5 = TSLA down
        _finish(id);
        (,,, uint8 res, int256 sa, int256 sb) = kr.rounds(id);
        _eq(res, 1, "NVDA wins");
        require(sa > 0 && sb < 0, "scores");
        // pot 18, fee 0.54, net 17.46; alice 2/8, carol 6/8
        _eq(kr.claimable(id, alice), 4_365000, "alice");
        _eq(kr.claimable(id, carol), 13_095000, "carol");
        _eq(kr.claimable(id, bob), 0, "bob");
        vm.prank(alice);
        kr.claim(id);
        _eq(usdc.balanceOf(alice), 98e6 + 4_365000, "paid");
        kr.withdrawFees();
        _eq(usdc.balanceOf(treasury), 540000, "fee");
    }

    function test_invertedSideCanWin() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 1e6);
        _bet(bob, card, 1, 1e6);
        _run(id);
        tslaPool.setTick(-2050); // TSLA up 50 ticks
        _finish(id);
        (,,, uint8 res,,) = kr.rounds(id);
        _eq(res, 2, "TSLA wins");
    }

    function test_v2AgainstV3() public {
        uint256 id = kr.roundId(card2, kr.epochNow());
        _bet(alice, card2, 0, 1e6);
        _bet(bob, card2, 1, 1e6);
        _run(id);
        metaPool.setReserves(990e8, 707_000e6); // META ~ +2%
        nvdaPool.setTick(1020); // NVDA ~ +0.2%
        _finish(id);
        (,,, uint8 res, int256 sa, int256 sb) = kr.rounds(id);
        _eq(res, 2, "META wins");
        require(sb > sa && sa > 0, "scores");
    }

    function test_tieRefunds() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 1e6);
        _bet(bob, card, 1, 3e6);
        _run(id);
        _finish(id); // nothing traded
        (,,, uint8 res,,) = kr.rounds(id);
        _eq(res, 3, "refund");
        _eq(kr.claimable(id, bob), 3e6, "bob refund");
        _eq(kr.feesOwed(), 0, "no fee");
    }

    function test_oneSidedRefundsAtLock() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 1e6);
        _bet(carol, card, 0, 1e6);
        vm.warp(T + 60);
        kr.checkpoint(_ids(id));
        (,,, uint8 res,,) = kr.rounds(id);
        _eq(res, 3, "refund");
        vm.prank(carol);
        kr.claim(id);
        _eq(usdc.balanceOf(carol), 100e6, "carol whole");
    }

    function test_lateKeeperRefunds() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 1e6);
        _bet(bob, card, 1, 1e6);
        vm.warp(T + 60 + 46);
        kr.checkpoint(_ids(id));
        (,,, uint8 res,,) = kr.rounds(id);
        _eq(res, 3, "void");
    }

    function test_abandonedRoundRefundsWithoutKeeper() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 1e6);
        _bet(bob, card, 1, 1e6);
        vm.warp(T + 60 + 200);
        _eq(kr.resultOf(id), 3, "abandoned");
        vm.prank(alice);
        kr.claim(id);
        _eq(usdc.balanceOf(alice), 100e6, "refunded");
    }

    function test_checkpointTooEarlyIsNoop() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 1e6);
        _bet(bob, card, 1, 1e6);
        vm.warp(T + 60);
        kr.checkpoint(_ids(id));
        vm.warp(T + 70); // leg not finished
        kr.checkpoint(_ids(id));
        (,, uint8 stage,,,) = kr.rounds(id);
        _eq(stage, 1, "still stage 1");
    }

    function test_dueRoundsListsActiveRounds() public {
        uint256 id = kr.roundId(card, kr.epochNow());
        _bet(alice, card, 0, 1e6);
        _bet(bob, card, 1, 1e6);
        _eq(kr.dueRounds().length, 0, "not yet");
        vm.warp(T + 61);
        uint256[] memory d = kr.dueRounds();
        _eq(d.length, 1, "one due");
        _eq(d[0], id, "id");
    }

    function test_pausedAndRetiredCards() public {
        uint256 e = kr.epochNow();
        kr.setPaused(true);
        vm.prank(alice);
        vm.expectRevert(KombatRounds.Paused.selector);
        kr.back(card, e, 0, 1e6);
        kr.setPaused(false);
        kr.setCardLive(card, false);
        vm.prank(alice);
        vm.expectRevert(KombatRounds.BadParams.selector);
        kr.back(card, e, 0, 1e6);
    }
}
