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
    uint256 constant T = 6_000_000;
    uint256 single; // NVDA vs TSLA, one round
    uint256 bo3; // NVDA vs TSLA, best of three, KO at 1% round lead

    function setUp() public {
        vm.warp(T);
        usdc = new MockUSDC();
        kr = new KombatRounds(IERC20(address(usdc)), treasury);
        nvdaPool = new MockV3Pool(NVDA, USD, 1000);
        tslaPool = new MockV3Pool(USD, TSLA, -2000);
        metaPool = new MockV2Pool(META, USD, 1000e8, 700_000e6);
        single = kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA", 1, 0);
        bo3 = kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA", 3, 1e10);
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

    function _bet(address who, uint256 c, uint8 side, uint256 amt) internal returns (uint256 id) {
        (uint256 cur,) = kr.current(c);
        id = kr.fightId(c, cur);
        vm.prank(who);
        kr.back(c, cur, side, amt);
    }

    function _who(address w) internal pure returns (address[] memory a) {
        a = new address[](1);
        a[0] = w;
    }

    function _ids(uint256 id) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = id;
    }

    function _cp(uint256 id) internal {
        kr.checkpoint(_ids(id));
    }

    /// Play round r's scheduled minute: the tick moves land at its half. No keeper call.
    function _play(uint256 id, uint256 r, int256 nvdaTick, int256 tslaTick) internal returns (uint256 s) {
        s = kr.roundStart(id, r);
        vm.warp(s + 30);
        nvdaPool.setTick(nvdaTick);
        tslaPool.setTick(tslaTick);
    }

    /// Play round r and score it the moment its minute ends.
    function _round(uint256 id, uint256 r, int256 nvdaTick, int256 tslaTick) internal {
        uint256 s = _play(id, r, nvdaTick, tslaTick);
        vm.warp(s + 60);
        _cp(id);
    }

    function _f(uint256 id) internal view returns (uint8 round, uint8 winsA, uint8 winsB, uint8 result, bool ko) {
        KombatRounds.Fight memory f = kr.getFight(id);
        return (f.round, f.winsA, f.winsB, f.result, f.ko);
    }

    function test_detectsPoolsAndOpensWindow() public view {
        (,,,,, uint8 bo, uint64 ko) = kr.getCard(bo3);
        _eq(bo, 3, "bo3");
        _eq(ko, 1e10, "ko");
        (uint256 cur, uint256 bell) = kr.current(bo3);
        _eq(cur, 0, "first fight");
        _eq(bell, T + 300, "5 min window");
    }

    function test_rejectsBadCards() public {
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCard(META, address(nvdaPool), TSLA, address(tslaPool), "X", "Y", 1, 0);
        BrokenPool bp = new BrokenPool();
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCard(NVDA, address(bp), TSLA, address(tslaPool), "X", "Y", 1, 0);
        vm.expectRevert(KombatRounds.BadParams.selector);
        kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "X", "Y", 2, 0);
    }

    function test_singleRoundWinnerPaidProRata() public {
        uint256 id = _bet(alice, single, 0, 2e6);
        _bet(carol, single, 0, 6e6);
        _bet(bob, single, 1, 10e6);
        _round(id, 0, 1010, -1995); // NVDA +10 ticks, TSLA (token1) down 5
        (,,, uint8 res,) = _f(id);
        _eq(res, 1, "NVDA wins");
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

    function test_nextWindowOpensAfterFight() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        _round(id, 0, 1010, -2000);
        (uint256 cur, uint256 bell) = kr.current(single);
        _eq(cur, 1, "next fight");
        _eq(bell, T + 360 + 300, "fresh 5 min window after the fight");
    }

    function test_emptyWindowRollsForward() public {
        vm.warp(T + 700);
        (uint256 cur, uint256 bell) = kr.current(bo3);
        _eq(cur, 0, "same index");
        _eq(bell, T + 900, "rolled by 5 min steps");
        _bet(alice, bo3, 0, 1e6); // persists the rolled window
        _eq(kr.getFight(kr.fightId(bo3, 0)).bell, T + 900, "fight bell fixed by first bet");
    }

    function test_rejectsV2Pools() public {
        vm.expectRevert(KombatRounds.BadPool.selector); // can't be read at a past time
        kr.addCard(NVDA, address(nvdaPool), META, address(metaPool), "NVDA", "META", 1, 0);
    }

    function test_bellsOnWholeMinutes() public {
        vm.warp(T + 17);
        uint256 c = kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA", 1, 0);
        (, uint256 bell) = kr.current(c);
        _eq(bell % 60, 0, "whole minute");
        _eq(bell, T + 360, "at least 5 minutes away");
    }

    /// The keeper is 10 minutes late: the round is still scored on its own minute, not on later trades.
    function test_lateKeeperScoresTheScheduledMinute() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        uint256 s = _play(id, 0, 1010, -2000); // NVDA up in the minute
        vm.warp(s + 90);
        tslaPool.setTick(-2500); // a big TSLA move after the minute: must not count
        nvdaPool.setTick(500);
        vm.warp(s + 60 + 600);
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 1, "NVDA wins on the scheduled minute");
        KombatRounds.Snap memory sn = kr.getSnap(id, 3);
        _eq(sn.t, s + 60, "snapshot at the scheduled end");
    }

    /// Keeper down for a whole best-of-three: one call scores every round on its own minute.
    function test_restartCatchesUpAllRounds() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        _play(id, 0, 1005, -2000); // R1 NVDA
        _play(id, 1, 1005, -2010); // R2 TSLA
        uint256 s = _play(id, 2, 1015, -2010); // R3 NVDA
        vm.warp(s + 300);
        _cp(id);
        (uint8 round, uint8 wa, uint8 wb, uint8 res,) = _f(id);
        _eq(round, 3, "three rounds");
        _eq(wa, 2, "NVDA 2");
        _eq(wb, 1, "TSLA 1");
        _eq(res, 1, "NVDA wins");
    }

    /// What refunded every live fight so far: scoring pools with no swaps in the minute score exactly 0,
    /// every round is drawn, and a drawn fight is a refund. The fix is operational: score busy pools.
    function test_quietPoolsDrawEveryRoundAndRefund() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        for (uint256 r; r < 3; r++) {
            vm.warp(kr.roundStart(id, r) + 60);
            _cp(id);
        }
        (uint8 round, uint8 wa, uint8 wb, uint8 res,) = _f(id);
        _eq(round, 3, "three rounds");
        _eq(wa + wb, 0, "all drawn");
        _eq(res, 3, "refund");
    }

    /// Start-to-end scoring: a move in the last seconds of the minute counts in full.
    function test_lateMoveInTheMinuteCounts() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        uint256 s = kr.roundStart(id, 0);
        vm.warp(s + 50);
        nvdaPool.setTick(1002); // NVDA +2 ticks with 10s to go
        vm.warp(s + 60);
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 1, "NVDA wins on its end price");
        require(kr.getFight(id).lastA == 2e8, "score = 2 ticks = 2e8");
    }

    /// 1-1 and a drawn third round: the larger total margin takes the fight instead of a refund.
    function test_levelOnRoundsGoesToTotalMargin() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        _round(id, 0, 1005, -2000); // R1 NVDA by 5 ticks
        _round(id, 1, 1005, -2002); // R2 TSLA by 2 ticks (token1: tick down = TSLA up)
        _round(id, 2, 1005, -2002); // R3 nothing moves: drawn
        (uint8 round, uint8 wa, uint8 wb, uint8 res,) = _f(id);
        _eq(round, 3, "three rounds");
        _eq(wa, 1, "1");
        _eq(wb, 1, "1");
        require(kr.margin(id) == 3e8, "margin +3 ticks to NVDA");
        _eq(res, 1, "NVDA on margin");
    }

    function test_voidWhenHistoryGone() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        uint256 s = _play(id, 0, 1010, -2000);
        nvdaPool.setHistory(120); // pool remembers only 2 minutes
        vm.warp(s + 300);
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 3, "void: minute can't be read back");
    }

    function test_bestOfThreeBreakBetsAreEqualShares() public {
        uint256 id = _bet(alice, bo3, 0, 4e6); // NVDA, 1.0x
        _bet(bob, bo3, 1, 4e6); // TSLA, 1.0x
        _round(id, 0, 1005, -2000); // NVDA wins R1 (+5 ticks, under the KO line)
        (uint8 round, uint8 wa,,,) = _f(id);
        _eq(round, 1, "one round");
        _eq(wa, 1, "1-0");
        require(kr.bettingOpen(id), "break is open");
        (uint256 wA, uint256 wB) = kr.weights(id);
        _eq(wA, 10000, "leader 1x");
        _eq(wB, 10000, "trailer 1x: every dollar is one share");
        vm.prank(carol);
        kr.back(bo3, 0, 1, 2e6); // TSLA, 2e6 shares
        _eq(kr.getFight(id).shB, 6e6, "bob 4 + carol 2 shares");
        _round(id, 1, 1005, -2010); // TSLA (token1) +10 ticks: TSLA wins R2 -> 1-1
        (round, wa,,,) = _f(id);
        _eq(round, 2, "two rounds");
        (wA, wB) = kr.weights(id);
        _eq(wA, 10000, "level again 1x");
        _round(id, 2, 1005, -2020); // TSLA wins R3 -> 1-2
        (,,, uint8 res, bool ko) = _f(id);
        _eq(res, 2, "TSLA wins 2-1");
        require(!ko, "no ko");
        // pot 10, net 9.7; bob 4/6 shares, carol 2/6
        _eq(kr.claimable(id, bob), 6_466666, "bob");
        _eq(kr.claimable(id, carol), 3_233333, "carol");
        _eq(kr.claimable(id, alice), 0, "alice");
    }

    function test_twoNilEndsEarly() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        _round(id, 0, 1005, -2000);
        _round(id, 1, 1010, -2000);
        (uint8 round,,, uint8 res,) = _f(id);
        _eq(round, 2, "stopped after two");
        _eq(res, 1, "2-0");
    }

    function test_knockoutEndsFight() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        _round(id, 0, 1200, -2000); // NVDA +200 ticks ~ 2% > 1% KO line
        (uint8 round,,, uint8 res, bool ko) = _f(id);
        _eq(round, 1, "one round");
        _eq(res, 1, "KO");
        require(ko, "ko flag");
        (uint256 cur,) = kr.current(bo3);
        _eq(cur, 1, "card moved on");
    }

    function test_noBetsDuringAScoringMinute() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        uint256 s = kr.roundStart(id, 0);
        uint256[4] memory shut = [s, s + 59, s + 120, s + 179];
        for (uint256 i; i < 4; i++) {
            vm.warp(shut[i]);
            require(!kr.bettingOpen(id), "closed in a scoring minute");
            vm.prank(carol);
            vm.expectRevert(KombatRounds.Closed.selector);
            kr.back(bo3, 0, 0, 1e6);
        }
    }

    /// A bet in the break before the keeper has scored the round scores it first, at the right odds.
    function test_breakBetScoresTheRoundFirst() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        uint256 s = _play(id, 0, 1005, -2000); // NVDA wins R1
        vm.warp(s + 60);
        require(kr.bettingOpen(id), "break open by the clock");
        vm.prank(carol);
        kr.back(bo3, 0, 1, 1e6); // TSLA, the trailer: still 1 share per dollar
        (uint8 round, uint8 wa,,,) = _f(id);
        _eq(round, 1, "R1 scored by the bet");
        _eq(wa, 1, "1-0");
        _eq(kr.shB(id, carol), 1e6, "1x shares");
        vm.warp(s + 119);
        require(kr.bettingOpen(id), "still open at the end of the break");
        vm.warp(s + 120);
        require(!kr.bettingOpen(id), "closed at the R2 bell");
    }

    function test_tieRefunds() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 3e6);
        _round(id, 0, 1000, -2000); // nothing moved
        (,,, uint8 res,) = _f(id);
        _eq(res, 3, "refund");
        _eq(kr.claimable(id, bob), 3e6, "bob refund");
        _eq(kr.feesOwed(), 0, "no fee");
    }

    function test_oneSidedRefundsAtBell() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(carol, bo3, 0, 1e6);
        vm.warp(kr.roundStart(id, 0));
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 3, "refund");
        vm.prank(carol);
        kr.claim(id);
        _eq(usdc.balanceOf(carol), 100e6, "carol whole");
    }

    function test_keeperPastMaxLateRefunds() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        vm.warp(kr.roundStart(id, 0) + 60 + kr.MAX_LATE() + 1);
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 3, "void");
    }

    function test_abandonedFightRefundsAndCardMovesOn() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        vm.warp(T + 300 + 240 + 60 + kr.MAX_LATE() + 1);
        _eq(kr.resultOf(id), 3, "abandoned");
        (uint256 cur, uint256 bell) = kr.current(bo3);
        _eq(cur, 1, "next fight");
        require(bell > block.timestamp, "window ahead");
        vm.prank(alice);
        kr.claim(id);
        _eq(usdc.balanceOf(alice), 100e6, "refunded");
    }

    function _two(uint256 id, address a, address b) internal pure returns (uint256[] memory ids, address[] memory whos) {
        ids = new uint256[](2);
        whos = new address[](2);
        ids[0] = id;
        ids[1] = id;
        whos[0] = a;
        whos[1] = b;
    }

    function test_claimForSendsRefundsAtOnce() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 3e6);
        _round(id, 0, 1000, -2000); // nothing moved: refund
        _eq(kr.sweepable(id, bob), 3e6, "refund sweepable now");
        vm.prank(carol); // anyone can trigger it, but the money goes to bob
        kr.claimForMany(_ids(id), _who(bob));
        _eq(usdc.balanceOf(bob), 100e6, "bob refunded");
        _eq(usdc.balanceOf(carol), 100e6, "carol got nothing");
        _eq(kr.claimable(id, bob), 0, "claimed");
        _eq(kr.claimForMany(_ids(id), _who(bob)), 0, "nothing payable");
    }

    function test_claimForWaitsADayOnWinnings() public {
        uint256 id = _bet(alice, single, 0, 2e6);
        _bet(bob, single, 1, 2e6);
        _round(id, 0, 1010, -1995);
        _eq(kr.sweepable(id, alice), 0, "winner collects first");
        _eq(kr.claimForMany(_ids(id), _who(alice)), 0, "nothing payable");
        vm.warp(block.timestamp + 24 hours);
        uint256 win = kr.claimable(id, alice);
        _eq(kr.sweepable(id, alice), win, "sweepable after a day");
        kr.claimForMany(_ids(id), _who(alice));
        _eq(usdc.balanceOf(alice), 98e6 + win, "paid to alice");
        _eq(kr.sweepable(id, bob), 0, "loser has nothing");
    }

    function test_claimForAbandonedFight() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        vm.warp(T + 300 + 240 + 60 + kr.MAX_LATE() + 1);
        (uint256[] memory ids, address[] memory whos) = _two(id, alice, bob);
        _eq(kr.claimForMany(ids, whos), 2, "both refunded");
        _eq(usdc.balanceOf(alice), 100e6, "alice");
        _eq(usdc.balanceOf(bob), 100e6, "bob");
        (,,, uint8 res,) = _f(id);
        _eq(res, 3, "recorded as refund");
    }

    function test_claimForManySkipsFailures() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        _round(id, 0, 1000, -2000); // refund
        usdc.setBlocked(alice, true);
        (uint256[] memory ids, address[] memory whos) = _two(id, alice, bob);
        _eq(kr.claimForMany(ids, whos), 1, "only bob paid");
        _eq(usdc.balanceOf(bob), 100e6, "bob refunded");
        _eq(kr.claimable(id, alice), 1e6, "alice still claimable");
        _eq(kr.claimForMany(ids, whos), 0, "nothing left payable");
        usdc.setBlocked(alice, false);
        vm.prank(alice);
        kr.claim(id);
        _eq(usdc.balanceOf(alice), 100e6, "alice claims herself later");
    }

    function test_dueRounds() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        _eq(kr.dueRounds().length, 0, "not yet");
        vm.warp(kr.roundStart(id, 0) + 59);
        _eq(kr.dueRounds().length, 0, "minute not over");
        vm.warp(kr.roundStart(id, 0) + 60);
        uint256[] memory d = kr.dueRounds();
        _eq(d.length, 1, "one due");
        _eq(d[0], id, "id");
    }

    function test_stakeLimitsPauseRetire() public {
        vm.prank(alice);
        vm.expectRevert(KombatRounds.BadParams.selector);
        kr.back(single, 0, 0, 0.05e6);
        _bet(alice, single, 0, 6e6);
        vm.prank(alice);
        vm.expectRevert(KombatRounds.OverCap.selector);
        kr.back(single, 0, 1, 5e6);
        kr.setPaused(true);
        vm.prank(bob);
        vm.expectRevert(KombatRounds.Paused.selector);
        kr.back(single, 0, 0, 1e6);
        kr.setPaused(false);
        kr.setCardLive(single, false);
        vm.prank(bob);
        vm.expectRevert(KombatRounds.BadParams.selector);
        kr.back(single, 0, 0, 1e6);
    }

    /// The keeper rotates cards as curator: add and switch idle cards, never more than maxLive, never a busy card.
    function test_curatorRotatesIdleCardsWithinTheLiveCap() public {
        address cur = address(0xC0FFEE);
        vm.prank(alice);
        vm.expectRevert(KombatRounds.NotOwner.selector);
        kr.setCardLive(single, false);
        kr.setCurator(cur);
        _eq(kr.liveCount(), 2, "two live from setUp");
        // the curator may only list stock/USDC pools
        vm.prank(cur);
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA", 1, 0);
        MockV3Pool np = new MockV3Pool(NVDA, address(usdc), 1000);
        MockV3Pool tp = new MockV3Pool(address(usdc), TSLA, -2000);
        vm.prank(cur);
        kr.addCard(NVDA, address(np), TSLA, address(tp), "NVDA", "TSLA", 3, 1e10);
        vm.prank(cur);
        kr.addCard(NVDA, address(np), TSLA, address(tp), "NVDA", "TSLA", 1, 0);
        _eq(kr.liveCount(), 4, "four live");
        vm.prank(cur);
        vm.expectRevert(KombatRounds.TooManyLive.selector);
        kr.addCard(NVDA, address(np), TSLA, address(tp), "NVDA", "TSLA", 1, 0);
        // a card with stakes in its current fight can't be rotated out by the curator
        _bet(alice, bo3, 0, 1e6);
        vm.prank(cur);
        vm.expectRevert(KombatRounds.Busy.selector);
        kr.setCardLive(bo3, false);
        // an idle one can, which frees a slot
        vm.prank(cur);
        kr.setCardLive(single, false);
        _eq(kr.liveCount(), 3, "three live");
        vm.prank(cur);
        kr.setCardLive(single, true);
        _eq(kr.liveCount(), 4, "back to four");
        // the curator can't touch money settings
        vm.prank(cur);
        vm.expectRevert(KombatRounds.NotOwner.selector);
        kr.setFee(500, cur);
        // the owner can still retire a busy card; its fight still scores and pays
        kr.setCardLive(bo3, false);
        _eq(kr.liveCount(), 3, "owner retired the busy card");
    }

    /// A pool that quotes the stock in WETH is scored in dollars: its tick in WETH plus WETH's tick in USDC,
    /// read from both pools' price history at the same seconds. Covers both orientations of pool and bridge.
    function test_bridgedSidesScoreInDollars() public {
        address WETH = address(0xE7);
        MockV3Pool np = new MockV3Pool(NVDA, WETH, 500); // NVDA is token0, quoted in WETH
        MockV3Pool tp = new MockV3Pool(WETH, TSLA, 700); // TSLA is token1, quoted in WETH
        MockV3Pool wb = new MockV3Pool(address(usdc), WETH, -3000); // WETH/USDC with WETH as token1
        uint256 c = kr.addCardVia([NVDA, TSLA], [address(np), address(tp)], [address(wb), address(wb)], [bytes8("NVDA"), bytes8("TSLA")], 1, 0);
        (address ba, address bb) = kr.getBridges(c);
        require(ba == address(wb) && bb == address(wb), "bridges stored");
        uint256 id = _bet(alice, c, 0, 1e6);
        _bet(bob, c, 1, 1e6);
        uint256 s = kr.roundStart(id, 0);
        vm.warp(s + 50);
        np.setTick(502); // NVDA +2 ticks against WETH
        wb.setTick(-2997); // WETH -3 ticks against USDC (token1, so the tick rises)
        vm.warp(s + 60);
        _cp(id);
        require(kr.getFight(id).lastA == -1e8, "NVDA: +2 in WETH, -3 for WETH = -1 tick in dollars");
        require(kr.getFight(id).lastB == -3e8, "TSLA: flat in WETH = -3 ticks in dollars");
        (,,, uint8 res,) = _f(id);
        _eq(res, 1, "NVDA fell less in dollars");
    }

    function test_bridgeMustPairTheQuoteTokenWithUsdc() public {
        address WETH = address(0xE7);
        MockV3Pool np = new MockV3Pool(NVDA, WETH, 500);
        MockV3Pool tp = new MockV3Pool(address(usdc), TSLA, -2000);
        MockV3Pool notUsd = new MockV3Pool(WETH, USD, 3000); // WETH against some other token
        MockV3Pool wrongQuote = new MockV3Pool(META, address(usdc), 3000); // USDC, but not WETH
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCardVia([NVDA, TSLA], [address(np), address(tp)], [address(notUsd), address(0)], [bytes8("NVDA"), bytes8("TSLA")], 1, 0);
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCardVia([NVDA, TSLA], [address(np), address(tp)], [address(wrongQuote), address(0)], [bytes8("NVDA"), bytes8("TSLA")], 1, 0);
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCardVia([NVDA, TSLA], [address(np), address(tp)], [address(np), address(0)], [bytes8("NVDA"), bytes8("TSLA")], 1, 0);
        // the curator may list a WETH pool only with its bridge
        address cur = address(0xC0FFEE);
        kr.setCurator(cur);
        vm.prank(cur);
        vm.expectRevert(KombatRounds.BadPool.selector);
        kr.addCardVia([NVDA, TSLA], [address(np), address(tp)], [address(0), address(0)], [bytes8("NVDA"), bytes8("TSLA")], 1, 0);
        MockV3Pool wb = new MockV3Pool(WETH, address(usdc), 3000);
        vm.prank(cur);
        uint256 c = kr.addCardVia([NVDA, TSLA], [address(np), address(tp)], [address(wb), address(0)], [bytes8("NVDA"), bytes8("TSLA")], 1, 0);
        (address ba, address bb) = kr.getBridges(c);
        require(ba == address(wb) && bb == address(0), "only side A bridged");
    }

    /// The owner can set the fee anywhere from 0% to 15%, and it applies to the pot at settlement.
    function test_feeOwnerSettableUpTo15Percent() public {
        kr.setFee(0, treasury);
        _eq(kr.feeBps(), 0, "0%");
        kr.setFee(1500, treasury);
        _eq(kr.feeBps(), 1500, "15%");
        vm.expectRevert(KombatRounds.BadParams.selector);
        kr.setFee(1501, treasury);
        kr.setFee(500, treasury);
        uint256 id = _bet(alice, single, 0, 4e6);
        _bet(bob, single, 1, 6e6);
        _round(id, 0, 1010, -1995); // NVDA wins
        _eq(kr.claimable(id, alice), 9_500000, "pot 10 minus 5%");
    }
}
