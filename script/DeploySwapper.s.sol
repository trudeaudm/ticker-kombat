// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockSwapper} from "../src/StockSwapper.sol";

interface Vm {
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
    function envUint(string calldata) external view returns (uint256);
}

/// Base mainnet. Deploys the stateless, ownerless stock-rewards swapper.
///   forge script script/DeploySwapper.s.sol --rpc-url base --broadcast
contract DeploySwapper {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    function run() external {
        vm.startBroadcast(vm.envUint("PRIVATE_KEY"));
        new StockSwapper(USDC_BASE);
        vm.stopBroadcast();
    }
}
