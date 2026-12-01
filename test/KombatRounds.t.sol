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
    uint256 mixed; // NVDA vs META (v3 vs v2), one round

    function setUp() public {
        vm.warp(T);
        usdc = new MockUSDC();
        kr = new KombatRounds(IERC20(address(usdc)), treasury);
        nvdaPool = new MockV3Pool(NVDA, USD, 1000);
        tslaPool = new MockV3Pool(USD, TSLA, -2000);
        metaPool = new MockV2Pool(META, USD, 1000e8, 700_000e6);
        single = kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA", 1, 0);
        bo3 = kr.addCard(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA", 3, 1e10);
        mixed = kr.addCard(NVDA, address(nvdaPool), META, address(metaPool), "NVDA", "META", 1, 0);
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

    /// Snapshot round r on time; `moveA`/`moveB` tick moves land between the two legs.
    function _round(uint256 id, uint256 r, int256 nvdaTick, int256 tslaTick) internal {
        uint256 s = kr.roundStart(id, r);
        vm.warp(s);
        _cp(id);
        vm.warp(s + 30);
        _cp(id);
        nvdaPool.setTick(nvdaTick);
        tslaPool.setTick(tslaTick);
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

    function test_mixedPoolTypes() public {
        uint256 id = _bet(alice, mixed, 0, 1e6);
        _bet(bob, mixed, 1, 1e6);
        uint256 s = kr.roundStart(id, 0);
        vm.warp(s);
        _cp(id);
        vm.warp(s + 30);
        _cp(id);
        metaPool.setReserves(990e8, 707_000e6); // META ~ +2%
        nvdaPool.setTick(1020); // NVDA ~ +0.2%
        vm.warp(s + 60);
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 2, "META wins");
    }

    function test_bestOfThreeWithWeightedBreakBets() public {
        uint256 id = _bet(alice, bo3, 0, 4e6); // NVDA, 1.0x
        _bet(bob, bo3, 1, 4e6); // TSLA, 1.0x
        _round(id, 0, 1005, -2000); // NVDA wins R1 (+5 ticks, under the KO line)
        (uint8 round, uint8 wa,,,) = _f(id);
        _eq(round, 1, "one round");
        _eq(wa, 1, "1-0");
        require(kr.bettingOpen(id), "break is open");
        (uint256 wA, uint256 wB) = kr.weights(id);
        _eq(wA, 6666, "leader 0.67x");
        _eq(wB, 20000, "trailer 2x");
        vm.prank(carol);
        kr.back(bo3, 0, 1, 2e6); // TSLA at 2x -> 4e6 shares
        _eq(kr.getFight(id).shB, 8e6, "bob 4 + carol 4 shares");
        _round(id, 1, 1005, -2010); // TSLA (token1) +10 ticks: TSLA wins R2 -> 1-1
        (round, wa,,,) = _f(id);
        _eq(round, 2, "two rounds");
        (wA, wB) = kr.weights(id);
        _eq(wA, 10000, "level again 1x");
        _round(id, 2, 1005, -2020); // TSLA wins R3 -> 1-2
        (,,, uint8 res, bool ko) = _f(id);
        _eq(res, 2, "TSLA wins 2-1");
        require(!ko, "no ko");
        // pot 10, net 9.7; bob 4/8 shares, carol 4/8
        _eq(kr.claimable(id, bob), 4_850000, "bob");
        _eq(kr.claimable(id, carol), 4_850000, "carol");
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

    function test_noBetsDuringARound() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        uint256 s = kr.roundStart(id, 0);
        vm.warp(s);
        _cp(id);
        vm.prank(carol);
        vm.expectRevert(KombatRounds.Closed.selector);
        kr.back(bo3, 0, 0, 1e6);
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

    function test_lateKeeperRefunds() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        vm.warp(kr.roundStart(id, 0) + kr.GRACE() + 1);
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 3, "void");
    }

    function test_keeperTwoMinutesLateStillScores() public {
        uint256 id = _bet(alice, single, 0, 1e6);
        _bet(bob, single, 1, 1e6);
        vm.warp(kr.roundStart(id, 0) + 120); // server was redeploying
        _cp(id);
        (,,, uint8 res,) = _f(id);
        _eq(res, 0, "still live after a late first snapshot");
    }

    function test_abandonedFightRefundsAndCardMovesOn() public {
        uint256 id = _bet(alice, bo3, 0, 1e6);
        _bet(bob, bo3, 1, 1e6);
        vm.warp(T + 300 + 240 + 60 + 3 * kr.GRACE() + 1);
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
        vm.warp(T + 300 + 240 + 60 + 3 * kr.GRACE() + 1);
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
        vm.warp(kr.roundStart(id, 0) + 1);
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
}
