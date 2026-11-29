// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Testnet stand-in for a Chainlink tokenized-equity feed (8 decimals).
contract MockFeed {
    address public owner;
    string public description;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public round;

    constructor(string memory _description, int256 _answer) {
        owner = msg.sender;
        description = _description;
        _set(_answer);
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function set(int256 _answer) external {
        require(msg.sender == owner, "owner");
        _set(_answer);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (round, answer, updatedAt, updatedAt, round);
    }

    function _set(int256 a) internal {
        answer = a;
        updatedAt = block.timestamp;
        round++;
    }
}
