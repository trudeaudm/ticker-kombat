// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {KombatArena, IERC20, IFeed} from "../src/KombatArena.sol";

interface Vm {
    function startBroadcast() external;
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
    function envAddress(string calldata) external view returns (address);
    function envOr(string calldata, address) external view returns (address);
    function envOr(string calldata, uint256) external view returns (uint256);
    function envOr(string calldata, string calldata) external view returns (string memory);
}

interface IDecimals {
    function decimals() external view returns (uint8);
}

/// Base mainnet. Deploys the arena (unless ARENA is set) and opens one bout.
///
///   cp .env.example .env   # fill in PRIVATE_KEY (forge loads .env automatically)
///   forge script script/Deploy.s.sol --rpc-url base --broadcast
///
/// Optional env: ARENA (reuse an existing arena), START (unix, default now+2h),
/// DURATION (seconds, default 1 day), KO_BPS (default 300 = 3%).
contract Deploy {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    function run() external {
        address feedA = vm.envAddress("FEED_A");
        address feedB = vm.envAddress("FEED_B");
        _check(feedA);
        _check(feedB);
        uint64 start = uint64(vm.envOr("START", block.timestamp + 2 hours));
        uint64 end = start + uint64(vm.envOr("DURATION", uint256(1 days)));
        uint16 ko = uint16(vm.envOr("KO_BPS", uint256(300)));
        bytes8 ta = bytes8(bytes(vm.envOr("TICK_A", string("A"))));
        bytes8 tb = bytes8(bytes(vm.envOr("TICK_B", string("B"))));

        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        KombatArena arena = KombatArena(vm.envOr("ARENA", address(0)));
        if (address(arena) == address(0)) {
            arena = new KombatArena(IERC20(USDC_BASE), address(0xdead));
            arena.setFee(300, arena.owner()); // fees go to the deployer
        }
        arena.createBout(feedA, feedB, start, end, ko, ta, tb);
        vm.stopBroadcast();
    }

    /// Refuse to open a bout on anything that isn't a live 8-decimal price feed.
    function _check(address feed) internal view {
        require(IDecimals(feed).decimals() == 8, "feed must have 8 decimals");
        (, int256 ans,, uint256 updatedAt,) = IFeed(feed).latestRoundData();
        require(ans > 0, "feed has no price");
        require(block.timestamp - updatedAt < 3 days, "feed is stale");
    }
}
