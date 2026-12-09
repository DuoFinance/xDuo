// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title DrainableToken
/// @dev Test-only ERC20 that can be forcibly drained from any address. Used to
/// simulate an under-funded staking pool so the `pendingRewards` carry-forward
/// path can be exercised. Never deploy this to a production network.
contract DrainableToken is ERC20 {
    constructor(uint256 supply) ERC20("Drainable Token", "DRN") {
        _mint(msg.sender, supply);
    }

    /// @dev Moves `amount` from `from` to the caller without an allowance.
    function drain(address from, uint256 amount) external {
        _transfer(from, msg.sender, amount);
    }
}
