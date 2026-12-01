// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {KombatMarathon} from "../src/KombatMarathon.sol";
import {IERC20} from "../src/KombatArena.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {MockV3Pool, MockV2Pool} from "../src/MockPools.sol";

interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
}

contract KombatMarathonTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    MockUSDC usdc;
    KombatMarathon km;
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
    address dave = address(0xDA7E);
    address treasury = address(0x7EA);
    uint256 constant T = 7_200_000; // multiple of 3600
    uint256 constant START = T + 3600;
    uint256 constant END = START + 3600;
    uint256 track; // NVDA vs TSLA, hourly
    uint256 E; // the race starting at START

    function setUp() public {
        vm.warp(T);
        usdc = new MockUSDC();
        km = new KombatMarathon(IERC20(address(usdc)), treasury);
        nvdaPool = new MockV3Pool(NVDA, USD, 1000);
        tslaPool = new MockV3Pool(USD, TSLA, -2000);
        metaPool = new MockV2Pool(META, USD, 1000e8, 700_000e6);
        // hourly, 30 min pre-race, betting closes 15 min before the finish, 0.1% pair vol per minute
        track = km.addTrack(NVDA, address(nvdaPool), TSLA, address(tslaPool), "NVDA", "TSLA", 3600, 0, 3600, 1800, 900, 1e9);
        E = START / 3600;
        address[4] memory us = [alice, bob, carol, dave];
        for (uint256 i; i < 4; i++) {
            usdc.mint(us[i], 100e6);
            vm.prank(us[i]);
            usdc.approve(address(km), type(uint256).max);
        }
    }

    function _eq(uint256 a, uint256 b, string memory m) internal pure {
        require(a == b, m);
    }

    function _bet(address who, uint256 tr, uint8 side, uint256 amt) internal {
        vm.prank(who);
        km.back(tr, E, side, amt, 0);
    }

    function _who(address w) internal pure returns (address[] memory a) {
        a = new address[](1);
        a[0] = w;
    }

    function _ids(uint256 id) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = id;
    }

    function _keep(uint256 id) internal {
        km.checkpoint(_ids(id));
    }

    function _tickets(uint256 id, address who, uint8 side) internal view returns (uint256) {
        (,, uint256 ta, uint256 tb) = km.betOf(id, who);
        return side == 0 ? ta : tb;
    }

    function _result(uint256 id) internal view returns (uint8 res) {
        (,,,,, res,,,,,,) = km.races(id);
    }

    /// Start bell and start TWAP on time.
    function _start(uint256 id) internal {
        vm.warp(START);
        _keep(id);
        vm.warp(START + 300);
        _keep(id);
    }

    /// Keeper marks every two minutes from `from` up to `to`.
    function _marks(uint256 id, uint256 from, uint256 to) internal {
        for (uint256 t = from; t <= to; t += 120) {
            vm.warp(t);
            _keep(id);
        }
    }

    function _finishRace(uint256 id) internal {
        vm.warp(END - 300);
        _keep(id);
        vm.warp(END);
        _keep(id);
    }

    function test_preRaceBetsBuyOneTicketPerDollar() public {
        vm.warp(START - 1000);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 2e6);
        _bet(bob, track, 1, 3e6);
        _eq(_tickets(id, alice, 0), 2e6, "1:1 A");
        _eq(_tickets(id, bob, 1), 3e6, "1:1 B");
    }

    function test_bettingWindows() public {
        // too early
        vm.warp(START - 1801);
        vm.prank(alice);
        vm.expectRevert(KombatMarathon.Closed.selector);
        km.back(track, E, 0, 1e6, 0);
        vm.warp(START - 1000);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        uint256 id = km.raceId(track, E);
        // start window: no bets while the start price is measured
        vm.warp(START);
        _keep(id);
        vm.warp(START + 100);
        vm.prank(carol);
        vm.expectRevert(KombatMarathon.Closed.selector);
        km.back(track, E, 0, 1e6, 0);
        vm.warp(START + 300);
        _keep(id);
        _marks(id, START + 420, END - 900);
        // past the cutoff
        vm.warp(END - 900);
        vm.prank(carol);
        vm.expectRevert(KombatMarathon.Closed.selector);
        km.back(track, E, 0, 1e6, 0);
    }

    function test_leaderPaysLessTrailerPaysMore() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        _start(id);
        nvdaPool.setTick(1060); // NVDA +0.6%
        _marks(id, START + 420, START + 900);
        vm.warp(START + 960);
        (bool open, uint256 tA, uint256 pA, int256 lead) = km.quote(id, 0, 1e6);
        require(open && lead > 0, "NVDA leads");
        require(pA > 600_000 && pA < 950_000, "favourite");
        _bet(carol, track, 0, 1e6);
        _bet(dave, track, 1, 1e6);
        uint256 cA = _tickets(id, carol, 0);
        uint256 dB = _tickets(id, dave, 1);
        _eq(cA, tA, "quote matches");
        require(cA < 1e6, "leader buys < 1 ticket");
        require(dB > 1e6, "trailer buys > 1 ticket");
        require(dB > 2 * cA, "spread");
    }

    function test_lateBetsAreDiscounted() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        _start(id);
        _marks(id, START + 420, START + 420);
        vm.warp(START + 500); // nothing moved: even race, early
        _bet(carol, track, 0, 1e6);
        _marks(id, START + 600, END - 960);
        vm.warp(END - 905); // even race, right before the cutoff
        _bet(dave, track, 0, 1e6);
        uint256 early = _tickets(id, carol, 0);
        uint256 late = _tickets(id, dave, 0);
        require(early > 950_000 && early <= 1e6, "early ~ full");
        require(late >= 500_000 && late < 520_000, "late ~ half");
    }

    function test_winnersSplitByTickets() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 2e6);
        _bet(bob, track, 1, 2e6);
        _start(id);
        nvdaPool.setTick(1060);
        _marks(id, START + 420, START + 900);
        vm.warp(START + 960);
        _bet(carol, track, 0, 2e6); // backs the leader at a discount
        _marks(id, START + 1080, END - 960);
        _finishRace(id);
        _eq(_result(id), 1, "NVDA wins");
        uint256 net = 6e6 - 180_000;
        uint256 ta = _tickets(id, alice, 0);
        uint256 tc = _tickets(id, carol, 0);
        _eq(km.claimable(id, alice), (ta * net) / (ta + tc), "alice");
        _eq(km.claimable(id, carol), (tc * net) / (ta + tc), "carol");
        require(km.claimable(id, alice) > km.claimable(id, carol), "early bettor earns more");
        _eq(km.claimable(id, bob), 0, "bob");
        vm.prank(alice);
        km.claim(id);
        vm.prank(carol);
        km.claim(id);
        km.withdrawFees();
        _eq(usdc.balanceOf(treasury), 180_000, "3% fee");
        require(usdc.balanceOf(address(km)) < 3, "pot paid out");
    }

    function test_oneBlockSpikeBarelyMovesOdds() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        _start(id);
        _marks(id, START + 420, START + 900);
        vm.warp(START + 960);
        nvdaPool.setTick(5000); // someone shoves the pool in the bet's own block
        (,, uint256 pA,) = km.quote(id, 0, 1e6);
        _eq(pA, 500_000, "spike has zero weight in the TWAP");
    }

    function test_staleMarksPauseInRaceBetting() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        _start(id);
        vm.warp(START + 300 + 601); // keeper silent for 10 minutes
        vm.prank(carol);
        vm.expectRevert(KombatMarathon.Stale.selector);
        km.back(track, E, 0, 1e6, 0);
    }

    function test_slippageGuard() public {
        vm.warp(START - 600);
        vm.prank(alice);
        vm.expectRevert(KombatMarathon.Closed.selector);
        km.back(track, E, 0, 1e6, 1e6 + 1);
    }

    function test_stakeCapPerRace() public {
        vm.warp(START - 600);
        _bet(alice, track, 0, 6e6);
        vm.prank(alice);
        vm.expectRevert(KombatMarathon.OverCap.selector);
        km.back(track, E, 1, 5e6, 0);
    }

    function test_oneSidedRefundsAtFinish() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(carol, track, 0, 2e6);
        _start(id);
        _marks(id, START + 420, END - 960);
        vm.warp(END - 300);
        _keep(id);
        _eq(_result(id), 3, "refund");
        vm.prank(carol);
        km.claim(id);
        _eq(usdc.balanceOf(carol), 100e6, "carol whole");
    }

    function test_claimForRefundsNowWinningsAfterADay() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 2e6);
        _bet(bob, track, 1, 2e6);
        _start(id);
        nvdaPool.setTick(1060);
        _marks(id, START + 420, END - 960);
        _finishRace(id);
        _eq(_result(id), 1, "NVDA wins");
        uint256 win = km.claimable(id, alice);
        _eq(km.sweepable(id, alice), 0, "winner collects first");
        vm.warp(block.timestamp + 24 hours);
        uint256[] memory ids = new uint256[](2);
        address[] memory whos = new address[](2);
        ids[0] = id;
        ids[1] = id;
        whos[0] = alice;
        whos[1] = bob;
        vm.prank(carol);
        _eq(km.claimForMany(ids, whos), 1, "alice paid, bob lost");
        _eq(usdc.balanceOf(alice), 98e6 + win, "paid to alice");
        _eq(usdc.balanceOf(carol), 100e6, "caller gets nothing");
    }

    function test_claimForSendsRefundAtOnce() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        vm.warp(END + km.MAX_LATE() + 61); // abandoned
        km.claimForMany(_ids(id), _who(bob));
        _eq(usdc.balanceOf(bob), 100e6, "bob refunded");
        _eq(km.resultOf(id), 3, "refund recorded");
        _eq(km.claimForMany(_ids(id), _who(bob)), 0, "nothing payable");
    }

    function test_tieRefunds() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        _start(id);
        _marks(id, START + 420, END - 960);
        _finishRace(id); // nothing traded
        _eq(_result(id), 3, "tie");
        _eq(km.claimable(id, bob), 1e6, "bob refund");
        _eq(km.feesOwed(), 0, "no fee");
    }

    function test_lateKeeperRefunds() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        vm.warp(START + 300 + km.MAX_LATE() + 1);
        _keep(id);
        _eq(_result(id), 3, "void");
    }

    function test_abandonedRaceRefundsWithoutKeeper() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        vm.warp(END + km.MAX_LATE() + 61);
        _eq(km.resultOf(id), 3, "abandoned");
        vm.prank(alice);
        km.claim(id);
        _eq(usdc.balanceOf(alice), 100e6, "alice whole");
    }

    function test_rejectsV2Pools() public {
        vm.expectRevert(KombatMarathon.BadPool.selector); // can't be read at a past time
        km.addTrack(NVDA, address(nvdaPool), META, address(metaPool), "NVDA", "META", 3600, 0, 3600, 1800, 900, 1e9);
    }

    /// Keeper down over the start and over the finish: both TWAPs still cover their exact scheduled windows.
    function test_lateKeeperUsesScheduledWindows() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        vm.warp(START + 400);
        nvdaPool.setTick(900); // NVDA drops after the start window: must not lift the start level
        vm.warp(START + 700);
        _keep(id); // 700s late for the bell, 400s late for the end of the start TWAP
        _eq(km.getSnap(id, 0).t, START, "start at the bell");
        _eq(km.getSnap(id, 1).t, START + 300, "start TWAP end on schedule");
        vm.warp(END - 200);
        nvdaPool.setTick(1100); // NVDA up inside the finish window
        vm.warp(END + 300);
        nvdaPool.setTick(500); // a crash after the finish: must not count
        vm.warp(END + 500);
        _keep(id);
        _eq(km.getSnap(id, 3).t, END, "finish on schedule");
        _eq(_result(id), 1, "NVDA wins on the scheduled windows");
    }

    function test_voidWhenHistoryGone() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        nvdaPool.setHistory(200);
        vm.warp(START + 600);
        _keep(id);
        _eq(_result(id), 3, "void: start window can't be read back");
    }

    function test_invertedSideCanWin() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        _start(id);
        tslaPool.setTick(-2050); // TSLA up 50 ticks
        _marks(id, START + 420, END - 960);
        _finishRace(id);
        _eq(_result(id), 2, "TSLA wins");
    }

    function test_keeperStartsRacesWithNoBets() public {
        vm.warp(START);
        uint256[] memory due = km.dueRaces();
        bool found;
        for (uint256 i; i < due.length; i++) {
            if (due[i] == km.raceId(track, E)) found = true;
        }
        require(found, "start is due");
        uint256 id = km.raceId(track, E);
        _keep(id);
        vm.warp(START + 300);
        _keep(id);
        vm.warp(START + 420);
        _bet(carol, track, 0, 1e6); // first bet lands mid-race
        require(_tickets(id, carol, 0) > 900_000, "even odds");
    }

    function test_rejectsBadTiming() public {
        vm.expectRevert(KombatMarathon.BadParams.selector);
        km.addTrack(NVDA, address(nvdaPool), TSLA, address(tslaPool), "N", "T", 3600, 0, 3600, 1800, 100, 1e9);
        vm.expectRevert(KombatMarathon.BadParams.selector);
        km.addTrack(NVDA, address(nvdaPool), TSLA, address(tslaPool), "N", "T", 3600, 0, 900, 1800, 600, 1e9);
    }

    function test_rescheduleKeepsOpenRacesOnOldTimes() public {
        vm.warp(START - 600);
        uint256 id = km.raceId(track, E);
        _bet(alice, track, 0, 1e6);
        _bet(bob, track, 1, 1e6);
        // switch to 6-hour races, 1 hour of pre-race betting, close 1 hour before the finish
        uint256 t6 = km.reschedule(track, 21600, 0, 21600, 3600, 3600);
        (,,,,,, uint32 dur,,,, bool live6) = km.getTrack(t6);
        _eq(dur, 21600, "new length");
        require(live6, "new track live");
        (,,,,,,,,,, bool liveOld) = km.getTrack(track);
        require(!liveOld, "old track retired");
        // the race that already took bets still runs and settles on its 1-hour times
        _start(id);
        tslaPool.setTick(-2050);
        _marks(id, START + 420, END - 960);
        _finishRace(id);
        _eq(_result(id), 2, "old race settles");
        // the old schedule opens no new races
        uint256 next = START / 3600 + 2;
        vm.warp(next * 3600 - 600);
        vm.prank(carol);
        vm.expectRevert(KombatMarathon.Closed.selector);
        km.back(track, next, 0, 1e6, 0);
        // the new schedule takes bets on its own times
        uint256 e6 = (block.timestamp + 3600) / 21600;
        vm.warp(e6 * 21600 - 1000);
        vm.prank(carol);
        km.back(t6, e6, 0, 1e6, 0);
        (uint64 s6, uint64 en6,,,,,,,,,,) = km.races(km.raceId(t6, e6));
        _eq(en6 - s6, 21600, "6h race");
    }

    function test_addScheduleRunsSideBySide() public {
        uint256 daily = km.addSchedule(track, 86400, 52200, 23400, 3600, 3600); // 14:30-21:00 UTC
        (,,,,,,,,,, bool liveOld) = km.getTrack(track);
        require(liveOld, "hourly keeps running");
        (,,,, uint32 per,,,,,, bool liveD) = km.getTrack(daily);
        _eq(per, 86400, "daily");
        require(liveD, "daily live");
        vm.expectRevert(KombatMarathon.BadParams.selector);
        km.addSchedule(track, 3600, 0, 7200, 1800, 900); // overlapping races
        vm.prank(alice);
        vm.expectRevert(KombatMarathon.NotOwner.selector);
        km.reschedule(track, 21600, 0, 21600, 3600, 3600);
    }
}
