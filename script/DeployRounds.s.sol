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
    function envUint(string calldata, string calldata) external view returns (uint256[] memory);
    function envOr(string calldata, uint256) external view returns (uint256);
    function envOr(string calldata, string calldata, address[] calldata) external view returns (address[] memory);
    function getCode(string calldata) external view returns (bytes memory);
}

interface IPair {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function increaseObservationCardinalityNext(uint16) external;
}

/// Base mainnet. Deploys KombatRounds (unless ROUNDS is set) and adds fight cards.
/// Main-card pairs should be best of three (BOS 3), thinner wildcard pairs single round (BOS 1).
///
///   STOCKS=0xstockA1,0xstockB1,0xstockA2,0xstockB2   (B20 token addresses, two per card)
///   POOLS=0xpoolA1,0xpoolB1,0xpoolA2,0xpoolB2        (each stock's deepest stock/USDC pool)
///   TICKS=NVDA,TSLA,META,GOOGL
///   BOS=3,1                                         (rounds per card: 3 = best of three main card, 1 = wildcard)
///   KO_BPS=100                                      (optional: round lead that is a KO on best-of-three cards, default 1%)
///   FEE_BPS=500                                     (optional: house fee on a settled fight's pot, default 5%, owner can set 0-15%)
///   forge script script/DeployRounds.s.sol --rpc-url base --broadcast
///
///   OBS=500                                         (optional: oracle slots each pool gets, default 500)
///   CURATOR=0xkeeper                                (optional: wallet allowed to add and rotate cards, at most 4 live)
///   BRIDGES=0x0,0xwethUsdc,0x0,0x0                  (optional, one per stock: for a pool that quotes the stock in
///                                                    another token such as WETH, that token's USDC pool; 0x0 when
///                                                    the pool is already stock/USDC)
///
/// Each pool must be a Uniswap v3 / Aerodrome Slipstream pool (has observe) pairing the stock with USDC, or with
/// another token whose USDC pool is given in BRIDGES; such a stock is scored in dollars (its price in the token
/// times the token's dollar price, both from onchain price history).
/// Rounds are scored on their exact scheduled minute from the pool's oracle history, so each pool's
/// observation ring is grown to OBS slots (about 15 minutes even if every 2s block trades). Pools that
/// already have more keep them.
contract DeployRounds {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    function run() external {
        address[] memory stocks = vm.envAddress("STOCKS", ",");
        address[] memory pools = vm.envAddress("POOLS", ",");
        string[] memory ticks = vm.envString("TICKS", ",");
        uint256[] memory bos = vm.envUint("BOS", ",");
        uint64 ko = uint64(vm.envOr("KO_BPS", uint256(100)) * 1e8); // 1 bp = 1e-4 = 1e8 score units
        uint64 koWild = uint64(vm.envOr("KO_BPS_WILDCARD", uint256(0)) * 1e8); // one-round cards: their own KO (0 = none)
        require(stocks.length == pools.length && stocks.length == ticks.length && stocks.length % 2 == 0, "STOCKS, POOLS, TICKS must be equal, even-length lists");
        require(bos.length * 2 == stocks.length, "BOS needs one entry (1 or 3) per card");
        address[] memory bridges = vm.envOr("BRIDGES", ",", new address[](stocks.length));
        require(bridges.length == stocks.length, "BRIDGES needs one entry per stock (0x0 for a stock/USDC pool)");
        for (uint256 i; i < pools.length; i++) {
            address t0 = IPair(pools[i]).token0();
            address t1 = IPair(pools[i]).token1();
            // a stock/USDC pool, or one with a bridge (the contract checks the bridge pairs the quote token with USDC)
            require(bridges[i] != address(0) || (t0 == stocks[i] && t1 == USDC_BASE) || (t1 == stocks[i] && t0 == USDC_BASE), "pool not stock/USDC; set BRIDGES");
        }

        uint16 obs = uint16(vm.envOr("OBS", uint256(500)));
        vm.startBroadcast(vm.envUint("PRIVATE_KEY"));
        for (uint256 i; i < pools.length; i++) {
            IPair(pools[i]).increaseObservationCardinalityNext(obs); // one transaction per pool
        }
        for (uint256 i; i < bridges.length; i++) {
            if (bridges[i] != address(0)) IPair(bridges[i]).increaseObservationCardinalityNext(obs); // a repeat is a no-op
        }
        KombatRounds kr = KombatRounds(vm.envOr("ROUNDS", address(0)));
        if (address(kr) == address(0)) {
            // Deployed from the compiled artifact rather than `new`, so this script doesn't embed the whole
            // contract's bytecode and stay over the 24 KB size check itself.
            bytes memory code =
                abi.encodePacked(vm.getCode("KombatRounds.sol:KombatRounds"), abi.encode(IERC20(USDC_BASE), address(0xdead)));
            address a;
            assembly {
                a := create(0, add(code, 0x20), mload(code))
            }
            require(a != address(0), "deploy failed");
            kr = KombatRounds(a);
            kr.setFee(uint16(vm.envOr("FEE_BPS", uint256(500))), kr.owner()); // fees go to the deployer; 500 = 5%
        }
        for (uint256 i; i < stocks.length; i += 2) {
            uint8 bo = uint8(bos[i / 2]);
            kr.addCardVia( // same as addCard when both bridges are 0
                [stocks[i], stocks[i + 1]], [pools[i], pools[i + 1]], [bridges[i], bridges[i + 1]],
                [bytes8(bytes(ticks[i])), bytes8(bytes(ticks[i + 1]))], bo, bo == 3 ? ko : koWild
            );
        }
        address curator = vm.envOr("CURATOR", address(0)); // the keeper wallet, which rotates the cards
        if (curator != address(0) && kr.curator() != curator) kr.setCurator(curator);
        vm.stopBroadcast();
    }
}
