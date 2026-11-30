// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {SuretyHook} from "../../src/SuretyHook.sol";
import {SuretyMath} from "../../src/libraries/SuretyMath.sol";
import {TwapLib} from "../../src/libraries/TwapLib.sol";

/// @notice Test-only subclass exposing internals. The production hook keeps these out to stay under 24 KB.
contract SuretyHookHarness is SuretyHook {
    /// @dev Marks this as a test contract, so `forge build --sizes` doesn't hold it to the 24 KB deploy limit.
    bool public constant IS_TEST = true;

    constructor(IPoolManager pm, Config memory cfg, address initializer_) SuretyHook(pm, cfg, initializer_) {}

    function curatorAt(uint8 i) external view returns (Curator memory) {
        return curators[i];
    }

    function batchAt(uint256 id) external view returns (Batch memory) {
        return batches[id];
    }

    function sliceValue(uint8 i, uint160 sqrtP) external view returns (uint256) {
        return _sliceValue(i, sqrtP);
    }

    /// @dev Test-only: set a slice's starting value to put it a chosen distance from its benchmark.
    function setV0(uint8 i, uint256 v0) external {
        curators[i].v0 = v0;
    }

    /// @dev Slice value and benchmark right now, exactly as the breaker computes them.
    function liveScore(uint8 i) external view returns (uint256 v, uint256 b) {
        (uint256 fg0, uint256 fg1) = StateLibrary.getFeeGrowthGlobals(poolManager, poolKey.toId());
        return _liveScore(i, SuretyMath.sqrtAtTick(TwapLib.meanTick(twap, config.shortTwapWindow)), fg0, fg1);
    }

    /// @dev Depositor-owned value at any price (the production view uses the epoch mark).
    function navAt(uint160 sqrtP) external view returns (uint256) {
        return _nav(sqrtP);
    }

    /// @dev Where the TWAP observation ring is: newest slot and how many slots are filled.
    function twapRing() external view returns (uint16 index, uint16 count) {
        return (twap.index, twap.count);
    }

    /// @dev Test-only: lower the per-call settle reward cap to exercise it.
    function setMaxSettleReward(uint256 cap) external {
        config.maxSettleReward = cap;
    }

    function pendingShift() external view returns (uint8 from, uint8 to) {
        return (shiftFrom, shiftTo);
    }

    /// @dev Everything the hook's ERC-6909 claims must cover, per token.
    function accountedClaims() external view returns (uint256 claims0, uint256 claims1) {
        claims0 = reserve0;
        claims1 = reserve1 + rewardPool;
        for (uint8 i; i < MAX_CURATORS; i++) {
            Curator storage c = curators[i];
            claims0 += c.idle0;
            claims1 += c.idle1 + c.bond;
        }
    }

    function breakerCheckAt() external view returns (uint32) {
        return lastBreakerCheck;
    }

    function fullCheckAt() external view returns (uint32) {
        return lastFullCheck;
    }

    function isPoolBound() external view returns (bool) {
        return poolBound;
    }

    function thinFees() external view returns (uint256 floor, uint256 thin0, uint256 thin1) {
        return (guard.depthFloor, guard.thin0, guard.thin1);
    }
}
