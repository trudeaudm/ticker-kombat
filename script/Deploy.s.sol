// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {KombatArena, IERC20} from "../src/KombatArena.sol";
import {MockFeed} from "../src/MockFeed.sol";

interface Vm {
    function startBroadcast() external;
    function stopBroadcast() external;
    function envOr(string calldata, address) external view returns (address);
}

/// Base Sepolia: deploys two mock stock feeds, the arena (test USDC), and opens the first bout.
///   forge script script/Deploy.s.sol --rpc-url https://sepolia.base.org --broadcast --account <keystore>
contract Deploy {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    // Circle test USDC on Base Sepolia
    address constant USDC_SEPOLIA = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    function run() external {
        address usdc = vm.envOr("USDC", USDC_SEPOLIA);
        vm.startBroadcast();
        MockFeed nvda = new MockFeed("NVDAc / USD", 182_40000000);
        MockFeed tsla = new MockFeed("TSLAc / USD", 409_70000000);
        KombatArena arena = new KombatArena(IERC20(usdc), address(0xdead));
        arena.setFee(300, arena.owner()); // fees go to the deployer
        uint64 start = uint64(block.timestamp + 1 hours);
        arena.createBout(address(nvda), address(tsla), start, start + 1 hours, 200);
        vm.stopBroadcast();
    }
}
