// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {MockToken} from "./MockToken.sol";

/// @title Faucet
/// @notice Creates the demo's two test tokens and hands them out: 1 mETH and 3,000 mUSDC per address, at most once
///         every 24 hours. Enough to try a deposit, too little to move a deeply seeded pool. The owner can mint
///         more to seed the pool and fund the curators' bonds.
contract Faucet {
    uint256 public constant METH_PER_CLAIM = 1 ether;
    uint256 public constant MUSDC_PER_CLAIM = 3_000 ether;
    uint256 public constant COOLDOWN = 1 days;

    MockToken public immutable meth;
    MockToken public immutable musdc;
    address public immutable owner;

    mapping(address => uint256) public nextClaimAt;

    event Claimed(address indexed to, uint256 meth, uint256 musdc);

    error TooSoon(uint256 nextClaimAt);
    error OnlyOwner();

    /// @dev Uniswap orders a pool's two tokens by address, and the hook keeps bonds, slashes and settle rewards in the
    ///      second one (token1). mETH is placed in the lower half of the address space and mUSDC in the upper half, so
    ///      mUSDC is always token1 and those amounts are in dollars.
    constructor(address owner_) {
        owner = owner_;
        meth = _deployToken("Mock Ether", "mETH", false);
        musdc = _deployToken("Mock USD Coin", "mUSDC", true);
    }

    /// @dev CREATE2 at the first salt whose address falls in the wanted half: about two tries on average.
    function _deployToken(string memory name, string memory symbol, bool upperHalf) private returns (MockToken) {
        bytes32 codeHash = keccak256(bytes.concat(type(MockToken).creationCode, abi.encode(name, symbol, address(this))));
        uint256 salt;
        while (_inUpperHalf(bytes32(salt), codeHash) != upperHalf) salt++;
        return new MockToken{salt: bytes32(salt)}(name, symbol, address(this));
    }

    function _inUpperHalf(bytes32 salt, bytes32 codeHash) private view returns (bool) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, codeHash));
        return uint160(uint256(h)) >> 159 == 1;
    }

    /// @notice 1 mETH and 3,000 mUSDC to the caller, at most once every 24 hours.
    function claim() external {
        uint256 next = nextClaimAt[msg.sender];
        if (block.timestamp < next) revert TooSoon(next);
        nextClaimAt[msg.sender] = block.timestamp + COOLDOWN;
        meth.mint(msg.sender, METH_PER_CLAIM);
        musdc.mint(msg.sender, MUSDC_PER_CLAIM);
        emit Claimed(msg.sender, METH_PER_CLAIM, MUSDC_PER_CLAIM);
    }

    /// @notice Owner-only: mint any amount, to seed the pool and fund bonds.
    function ownerMint(address to, uint256 methAmount, uint256 musdcAmount) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (methAmount > 0) meth.mint(to, methAmount);
        if (musdcAmount > 0) musdc.mint(to, musdcAmount);
    }
}
