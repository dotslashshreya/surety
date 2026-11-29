// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";

import {SuretyBase} from "./utils/SuretyBase.sol";
import {SuretyHook} from "../src/SuretyHook.sol";
import {SuretyMath} from "../src/libraries/SuretyMath.sol";

/// @notice Pins the storage layout the dashboard reads (frontend/src/chain/layout.ts). The hook has no view that
///         returns a curator's raw fields, so the dashboard decodes these slots itself: if a contract change moves
///         them, this fails and both places must be updated.
contract SuretyDashboardTest is SuretyBase {
    using StateLibrary for IPoolManager;

    uint256 constant CURATORS_SLOT = 138;
    uint256 constant SLOTS_PER_CURATOR = 9;
    uint256 constant FG0_START_SLOT = 167;
    uint256 constant FG1_START_SLOT = 168;
    uint256 constant GUARD_SLOT = 178; // SuretyMath.BenchGuard: depthFloor, thin0, thin1

    function _word(uint256 slot) internal view returns (uint256) {
        return uint256(vm.load(address(hook), bytes32(slot)));
    }

    function _assertCuratorDecodes(uint8 i) internal view {
        SuretyHook.Curator memory c = hook.curatorAt(i);
        uint256 base = CURATORS_SLOT + SLOTS_PER_CURATOR * i;
        uint256 w0 = _word(base);
        assertEq(address(uint160(w0)), c.owner, "owner");
        assertEq((w0 >> 160) & 0xff != 0, c.active, "active");
        assertEq((w0 >> 168) & 0xff != 0, c.exiting, "exiting");
        assertEq((w0 >> 176) & 0xff != 0, c.frozen, "frozen");
        assertEq((w0 >> 184) & 0xff != 0, c.needsRearm, "needsRearm");
        assertEq(int24(uint24(w0 >> 192)), c.tickLower, "tickLower");
        assertEq(int24(uint24(w0 >> 216)), c.tickUpper, "tickUpper");
        assertEq(uint128(_word(base + 1) >> 128), c.liquidity, "liquidity");
        assertEq(_word(base + 2), c.bond, "bond");
        assertEq(_word(base + 3), c.idle0, "idle0");
        assertEq(_word(base + 4), c.idle1, "idle1");
        assertEq(_word(base + 5), c.v0, "v0");
        assertEq(int256(_word(base + 6)), c.lastExcess, "lastExcess");
        assertEq(_word(base + 7), c.fg0Freeze, "fg0Freeze");
        assertEq(_word(base + 8), c.fg1Freeze, "fg1Freeze");
    }

    function test_curatorSlots_matchTheStruct_liveFrozenAndEmpty() public {
        _bootstrap();
        _swap(true, 1 ether);
        _assertCuratorDecodes(0);
        _assertCuratorDecodes(1);
        _assertCuratorDecodes(2); // empty slot

        vm.warp(vm.getBlockTimestamp() + 60);
        _swap(true, 80 ether);
        _hold(6 minutes);
        assertTrue(hook.curatorAt(1).frozen, "precondition: a frozen slice with freeze snapshots");
        assertTrue(hook.curatorAt(1).fg0Freeze > 0);
        _assertCuratorDecodes(1);

        _warpToEpochEnd();
        _hold(1 minutes);
        vm.prank(keeper);
        hook.settle();
        assertTrue(hook.curatorAt(1).needsRearm, "precondition: slashed and waiting to re-arm");
        assertTrue(hook.curatorAt(1).lastExcess < 0);
        _assertCuratorDecodes(0);
        _assertCuratorDecodes(1);
    }

    /// The dashboard computes its gauge by calling the same deployed library the breaker uses. A library's selectors
    /// spell out type names such as IPoolManager, so the dashboard declares them by hand: pinned here.
    function test_librarySelectors_theDashboardCalls() public pure {
        assertEq(SuretyMath.sqrtAtTick.selector, bytes4(keccak256("sqrtAtTick(int24)")));
        assertEq(SuretyMath.benchmark.selector, bytes4(keccak256("benchmark(uint256,uint160,uint160,uint256,uint256)")));
        assertEq(
            SuretyMath.positionValue.selector,
            bytes4(keccak256("positionValue(uint160,int24,int24,uint128,uint256,uint256)"))
        );
        assertEq(
            SuretyMath.livePositionValue.selector,
            bytes4(
                keccak256("livePositionValue(IPoolManager,bytes32,address,int24,int24,bytes32,uint256,uint256,uint160)")
            )
        );
    }

    /// The benchmark guard: the depth it assumes and the fee growth it leaves out, for each token.
    function test_benchGuardSlots() public {
        _deposit(alice, 100 ether, 100 ether);
        _register(careful, 20 ether, -300, 300);
        _register(reckless, 20 ether, -300, 300);
        _roll();
        PoolSwapTest swapper = _priceLimitSwapper();
        vm.warp(vm.getBlockTimestamp() + 60);
        _swapTo(swapper, -360); // out of both ranges: now the guard leaves growth out, of both tokens
        _swapTo(swapper, -900);
        _swapTo(swapper, -360);
        (uint256 depth, uint256 thin0, uint256 thin1) = hook.thinFees();
        assertGt(thin0, 0, "precondition");
        assertGt(thin1, 0, "precondition");
        assertEq(_word(GUARD_SLOT), depth, "depthFloor");
        assertEq(_word(GUARD_SLOT + 1), thin0, "thin0");
        assertEq(_word(GUARD_SLOT + 2), thin1, "thin1");
    }

    function test_epochFeeGrowthSlots() public {
        _bootstrap();
        _swap(true, 1 ether);
        _swap(false, 1 ether);
        _roll(); // enforcement snapshots the pool's fee growth; nothing trades after it
        (uint256 fg0, uint256 fg1) = poolManager.getFeeGrowthGlobals(poolId);
        assertGt(fg0, 0);
        assertGt(fg1, 0);
        assertEq(_word(FG0_START_SLOT), fg0, "fg0Start");
        assertEq(_word(FG1_START_SLOT), fg1, "fg1Start");
    }
}
