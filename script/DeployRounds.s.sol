// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {KombatRounds} from "../src/KombatRounds.sol";
import {IERC20} from "../src/KombatArena.sol";

interface Vm {
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
    function envUint(string calldata) external view returns (uint256);
    function envOr(string calldata, address) external view returns (address);
    function envAddress(string calldata, string calldata) external view returns (address[] memory);
    function envString(string calldata, string calldata) external view returns (string[] memory);
}

interface IPair {
    function token0() external view returns (address);
    function token1() external view returns (address);
}

/// Base mainnet. Deploys KombatRounds (unless ROUNDS is set) and adds fight cards.
///
///   STOCKS=0xstockA1,0xstockB1,0xstockA2,0xstockB2   (B20 token addresses, two per card)
///   POOLS=0xpoolA1,0xpoolB1,0xpoolA2,0xpoolB2        (each stock's deepest stock/USDC pool)
///   TICKS=NVDA,TSLA,META,GOOGL
///   forge script script/DeployRounds.s.sol --rpc-url base --broadcast
///
/// Each pool must pair the stock with USDC and be a Uniswap v3 / Aerodrome Slipstream pool
/// (has observe) or an Aerodrome v2 pool (has currentCumulativePrices). Anything else reverts.
contract DeployRounds {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    function run() external {
        address[] memory stocks = vm.envAddress("STOCKS", ",");
        address[] memory pools = vm.envAddress("POOLS", ",");
        string[] memory ticks = vm.envString("TICKS", ",");
        require(stocks.length == pools.length && stocks.length == ticks.length && stocks.length % 2 == 0, "STOCKS, POOLS, TICKS must be equal, even-length lists");
        for (uint256 i; i < pools.length; i++) {
            address t0 = IPair(pools[i]).token0();
            address t1 = IPair(pools[i]).token1();
            require((t0 == stocks[i] && t1 == USDC_BASE) || (t1 == stocks[i] && t0 == USDC_BASE), "pool must be stock/USDC");
        }

        vm.startBroadcast(vm.envUint("PRIVATE_KEY"));
        KombatRounds kr = KombatRounds(vm.envOr("ROUNDS", address(0)));
        if (address(kr) == address(0)) {
            kr = new KombatRounds(IERC20(USDC_BASE), address(0xdead));
            kr.setFee(300, kr.owner()); // fees go to the deployer
        }
        for (uint256 i; i < stocks.length; i += 2) {
            kr.addCard(stocks[i], pools[i], stocks[i + 1], pools[i + 1], bytes8(bytes(ticks[i])), bytes8(bytes(ticks[i + 1])));
        }
        vm.stopBroadcast();
    }
}
