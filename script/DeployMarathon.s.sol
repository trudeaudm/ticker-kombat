// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {KombatMarathon} from "../src/KombatMarathon.sol";
import {IERC20} from "../src/KombatArena.sol";

interface Vm {
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
    function envUint(string calldata) external view returns (uint256);
    function envOr(string calldata, address) external view returns (address);
    function envOr(string calldata, uint256) external view returns (uint256);
    function envAddress(string calldata, string calldata) external view returns (address[] memory);
    function envString(string calldata, string calldata) external view returns (string[] memory);
    function envUint(string calldata, string calldata) external view returns (uint256[] memory);
    function getCode(string calldata) external view returns (bytes memory);
}

interface IPair {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function increaseObservationCardinalityNext(uint16) external;
}

/// Base mainnet. Deploys KombatMarathon (unless MARATHON is set) and adds race tracks.
///
///   M_STOCKS=0xstockA1,0xstockB1,0xstockA2,0xstockB2   (two per track)
///   M_POOLS=0xpoolA1,0xpoolB1,0xpoolA2,0xpoolB2        (each stock's deepest stock/USDC pool)
///   M_TICKS=NVDA,TSLA,META,GOOGL
///   M_SIGMAS=1200000000,900000000                      (one per track, from `node script/sigma.js`)
///   Optional timing, same for every track (defaults: hourly races, 30 min pre-race, close 15 min early):
///   M_PERIOD=3600 M_PHASE=0 M_DURATION=3600 M_PREOPEN=1800 M_CLOSE_BEFORE=900
///   forge script script/DeployMarathon.s.sol --rpc-url base --broadcast
contract DeployMarathon {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    uint32[5] internal T; // period, phase, duration, preOpen, closeBefore

    function _add(KombatMarathon km, address sa, address pa, address sb, address pb, string memory ta, string memory tb, uint64 sg)
        internal
    {
        km.addTrack(sa, pa, sb, pb, bytes8(bytes(ta)), bytes8(bytes(tb)), T[0], T[1], T[2], T[3], T[4], sg);
    }

    function run() external {
        address[] memory stocks = vm.envAddress("M_STOCKS", ",");
        address[] memory pools = vm.envAddress("M_POOLS", ",");
        string[] memory ticks = vm.envString("M_TICKS", ",");
        uint256[] memory sigmas = vm.envUint("M_SIGMAS", ",");
        require(
            stocks.length == pools.length && stocks.length == ticks.length && stocks.length % 2 == 0,
            "M_STOCKS, M_POOLS, M_TICKS must be equal, even-length lists"
        );
        require(sigmas.length * 2 == stocks.length, "one M_SIGMAS entry per track");
        for (uint256 i; i < pools.length; i++) {
            address t0 = IPair(pools[i]).token0();
            address t1 = IPair(pools[i]).token1();
            require((t0 == stocks[i] && t1 == USDC_BASE) || (t1 == stocks[i] && t0 == USDC_BASE), "pool must be stock/USDC");
        }
        for (uint256 i; i < sigmas.length; i++) {
            // 0.01%/min .. 2%/min; outside that the number is almost certainly in the wrong units
            require(sigmas[i] >= 1e8 && sigmas[i] <= 2e10, "sigma out of range");
        }
        uint32[5] memory tm = [
            uint32(vm.envOr("M_PERIOD", uint256(3600))),
            uint32(vm.envOr("M_PHASE", uint256(0))),
            uint32(vm.envOr("M_DURATION", uint256(3600))),
            uint32(vm.envOr("M_PREOPEN", uint256(1800))),
            uint32(vm.envOr("M_CLOSE_BEFORE", uint256(900)))
        ];

        vm.startBroadcast(vm.envUint("PRIVATE_KEY"));
        // start and finish windows are read back from each pool's oracle history: give each pool ~15 minutes of it
        uint16 obs = uint16(vm.envOr("OBS", uint256(500)));
        for (uint256 i; i < pools.length; i++) {
            IPair(pools[i]).increaseObservationCardinalityNext(obs);
        }
        KombatMarathon km = KombatMarathon(vm.envOr("MARATHON", address(0)));
        if (address(km) == address(0)) {
            // Deployed from the compiled artifact rather than `new`, so this script doesn't embed the whole
            // contract's bytecode and stay over the 24 KB size check itself.
            bytes memory code =
                abi.encodePacked(vm.getCode("KombatMarathon.sol:KombatMarathon"), abi.encode(IERC20(USDC_BASE), address(0xdead)));
            address a;
            assembly {
                a := create(0, add(code, 0x20), mload(code))
            }
            require(a != address(0), "deploy failed");
            km = KombatMarathon(a);
            km.setFee(300, km.owner()); // fees go to the deployer
        }
        T = tm;
        for (uint256 i; i < stocks.length; i += 2) {
            _add(km, stocks[i], pools[i], stocks[i + 1], pools[i + 1], ticks[i], ticks[i + 1], uint64(sigmas[i / 2]));
        }
        vm.stopBroadcast();
    }
}
