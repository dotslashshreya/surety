// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager, SwapParams} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";

import {SuretyBase} from "./utils/SuretyBase.sol";
import {SuretyHook} from "../src/SuretyHook.sol";
import {ScoreLib} from "../src/libraries/ScoreLib.sol";

/// @notice Behaviour exactly at the edges: the TWAP ring wrapping, epoch boundaries, guardrail limits, reward caps.
contract SuretyBoundariesTest is SuretyBase {
    using StateLibrary for IPoolManager;

    /// The hook keeps 128 TWAP observations. On a live deployment the ring fills within hours and wraps. After that
    /// the TWAP must stay exact, a window longer than the history must clamp instead of reverting, and the breaker
    /// and settlement must keep working.
    function test_twapRing_wrapsAround_staysCorrect() public {
        _bootstrap();
        for (uint256 i; i < 140; i++) {
            vm.warp(vm.getBlockTimestamp() + 13); // above the 12 s minimum, so every swap writes an observation
            _swap(i % 2 == 0, 1e12);
        }
        (uint16 index, uint16 count) = hook.twapRing();
        assertEq(count, 128, "ring is full");
        assertLt(index, 127, "and has wrapped past the end");

        // Move the price and hold it: the 5-minute TWAP must land on the new tick.
        vm.warp(vm.getBlockTimestamp() + 13);
        _swap(true, 30 ether);
        int24 moved = _tick();
        _hold(6 minutes);
        int24 t5 = hook.twapTick(5 minutes);
        assertApproxEqAbs(t5, moved, 2, "5-minute TWAP exact after wrapping");

        // A window longer than the retained history clamps to the oldest observation instead of reverting.
        int24 tDay = hook.twapTick(1 days);
        assertGe(tDay, moved - 2);
        assertLe(tDay, 2);

        // Settlement still works on top of the wrapped ring.
        vm.warp(hook.epochEnd());
        _hold(1 minutes);
        vm.prank(keeper);
        hook.settle();
        _assertClaimsMatch();
    }

    /// One second before the epoch ends, a swap does not score it; at the end, it does.
    function test_epochBoundary_oneSecondEarly_doesNotScore() public {
        _bootstrap();
        uint64 id = hook.epochId();
        vm.warp(hook.epochEnd() - 1);
        _swap(true, 1e12);
        assertEq(hook.epochId(), id, "not yet");
        assertFalse(hook.reallocPending());
        vm.warp(vm.getBlockTimestamp() + 1);
        _swap(false, 1e12);
        assertEq(hook.epochId(), id + 1, "scored at exactly epochEnd");
    }

    /// Range centre within D = 1000 ticks of the TWAP. Centres are multiples of 30, so 990 is the last allowed and
    /// 1020 the first rejected, on both sides.
    function test_setRange_centreDistanceLimit() public {
        vm.startPrank(careful);
        hook.registerCurator(5 ether);
        hook.setRange(660, 1320); // centre 990
        vm.expectRevert(SuretyHook.RangeTooFar.selector);
        hook.setRange(720, 1320); // centre 1020
        hook.setRange(-1320, -660); // centre -990
        vm.expectRevert(SuretyHook.RangeTooFar.selector);
        hook.setRange(-1320, -720); // centre -1020
        vm.stopPrank();
    }

    /// Ranges must stay within the usable ticks for the pool's spacing; exactly W_min wide is allowed.
    function test_setRange_tickLimits_andMinWidth() public {
        int24 lo = TickMath.minUsableTick(SPACING);
        int24 hi = TickMath.maxUsableTick(SPACING);
        vm.startPrank(careful);
        hook.registerCurator(5 ether);
        vm.expectRevert(SuretyHook.InvalidRange.selector);
        hook.setRange(lo - SPACING, 0);
        vm.expectRevert(SuretyHook.InvalidRange.selector);
        hook.setRange(0, hi + SPACING);
        vm.expectRevert(SuretyHook.InvalidRange.selector);
        hook.setRange(-300, 240); // 540 wide: one spacing short of W_min
        hook.setRange(-300, 300); // exactly 600: allowed
        vm.stopPrank();
        assertEq(hook.curatorAt(0).tickUpper - hook.curatorAt(0).tickLower, 600);
    }

    /// R = 3 range changes per epoch; the count resets when a new epoch starts.
    function test_rebalanceCounter_resetsNextEpoch() public {
        vm.startPrank(careful);
        hook.registerCurator(5 ether);
        hook.setRange(-600, 600);
        hook.setRange(-1200, 1200);
        hook.setRange(-1800, 1800);
        vm.expectRevert(SuretyHook.TooManyRebalances.selector);
        hook.setRange(-600, 600);
        vm.stopPrank();

        _warpToEpochEnd();
        vm.prank(keeper);
        hook.settle();

        vm.prank(careful);
        hook.setRange(-600, 600);
        assertEq(hook.curatorAt(0).rebalances, 1, "fresh count in the new epoch");
    }

    /// One settle() pays at most maxSettleReward; the rest waits in the pool for the next caller.
    function test_settleReward_cappedPerCall() public {
        _bootstrap();
        _swap(true, 60 ether);
        vm.warp(hook.epochEnd());
        _swap(true, 0.001 ether); // scores and slashes
        uint256 pool = hook.rewardPool();
        assertGt(pool, 0);
        hook.setMaxSettleReward(pool / 3);

        _hold(6 minutes);
        uint256 before = token1.balanceOf(keeper);
        vm.prank(keeper);
        hook.settle();
        assertEq(token1.balanceOf(keeper) - before, pool / 3, "capped");
        assertEq(hook.rewardPool(), pool - pool / 3, "the rest stays for later callers");
        _assertClaimsMatch();
    }

    /// With no curators and a one-token reserve, the anchor can't be built (full range needs both tokens), so the
    /// deposit waits idle, fully accounted for, instead of reverting.
    function test_anchor_oneSidedReserve_staysIdle() public {
        _deposit(alice, 0, 50 ether);
        _warpToEpochEnd();
        vm.prank(keeper);
        hook.settle();
        assertEq(hook.anchorLiquidity(), 0);
        assertEq(hook.reserve1(), 50 ether);
        assertEq(hook.totalValue(), 50 ether);
        vm.prank(alice);
        (uint256 got,,) = hook.claim(1);
        assertEq(got, 50 ether);
        _assertClaimsMatch();
    }

    // ---------------------------------------------------------------- exact excess (bond and fee boundaries)

    /// Ends an epoch in which nobody traded, with the reckless curator's excess set to exactly `e` and the careful
    /// one's to zero. With no trade the price never moves and no fees accrue, so each benchmark is exactly v0.
    function _rollWithExcess(int256 e) internal returns (Vm.Log[] memory logs) {
        uint160 mark = hook.markSqrtPrice();
        hook.setV0(0, hook.sliceValue(0, mark));
        hook.setV0(1, uint256(int256(hook.sliceValue(1, mark)) - e));
        vm.recordLogs();
        _roll();
        logs = vm.getRecordedLogs();
        (bool scored, bytes memory data) = _eventFor(logs, SuretyHook.CuratorScored.selector, reckless);
        assertTrue(scored);
        (, uint256 v1, uint256 b) = abi.decode(data, (uint256, uint256, uint256));
        assertEq(int256(v1) - int256(b), e, "the epoch was scored with exactly this excess");
    }

    function _eventFor(Vm.Log[] memory logs, bytes32 sig, address curator)
        internal
        pure
        returns (bool, bytes memory)
    {
        for (uint256 i; i < logs.length; i++) {
            Vm.Log memory l = logs[i];
            if (l.topics.length == 3 && l.topics[0] == sig && l.topics[2] == bytes32(uint256(uint160(curator)))) {
                return (true, l.data);
            }
        }
        return (false, "");
    }

    function test_lossEqualToBond_takesItAll_thenNothingLeftToClaim() public {
        hook.setMaxSettleReward(0); // so the slash's reward share stays in the pool where it can be read
        _bootstrap();
        uint256 bond = hook.curatorAt(1).bond;
        uint256 pool = hook.rewardPool();

        Vm.Log[] memory logs = _rollWithExcess(-int256(bond));
        assertEq(hook.curatorAt(1).bond, 0);
        (bool slashed, bytes memory data) = _eventFor(logs, SuretyHook.CuratorSlashed.selector, reckless);
        assertTrue(slashed);
        assertEq(abi.decode(data, (uint256)), bond);
        assertEq(hook.rewardPool() - pool, bond * defaultConfig().settleRewardBps / 10_000);
        // The same settle() reallocated: the cap is k × 0, so the slice got nothing.
        SuretyHook.Curator memory r = hook.curatorAt(1);
        assertEq(uint256(r.liquidity) + r.idle0 + r.idle1, 0, "no capital for a curator with no bond");
        _assertClaimsMatch();

        // Leaving with no bond: claimBond pays 0 and does not revert.
        vm.prank(reckless);
        hook.exitCurator();
        _roll();
        _roll();
        uint256 balance = token1.balanceOf(reckless);
        vm.prank(reckless);
        hook.claimBond();
        assertEq(token1.balanceOf(reckless), balance);
        assertEq(hook.curatorAt(1).owner, address(0), "the slot is free again");
        _assertClaimsMatch();
    }

    function test_lossOneWeiUnderBond_leavesOneWei() public {
        _bootstrap();
        uint256 bond = hook.curatorAt(1).bond;
        _rollWithExcess(-int256(bond - 1));
        assertEq(hook.curatorAt(1).bond, 1);
        assertTrue(hook.curatorAt(1).active, "still a curator, with a 1 wei bond");
        _assertClaimsMatch();
    }

    function test_excessOfMinusOne_slashesOneWei() public {
        _bootstrap();
        uint256 bond = hook.curatorAt(1).bond;
        Vm.Log[] memory logs = _rollWithExcess(-1);
        assertEq(hook.curatorAt(1).bond, bond - 1);
        (bool slashed, bytes memory data) = _eventFor(logs, SuretyHook.CuratorSlashed.selector, reckless);
        assertTrue(slashed);
        assertEq(abi.decode(data, (uint256)), 1);
        _assertClaimsMatch();
    }

    /// At zero there is neither slash nor fee. From +1 to +4 wei the 20% fee rounds to zero, in depositors' favour.
    function test_excessFromZeroToFour_movesNothing() public {
        _bootstrap();
        uint256 snap = vm.snapshotState();
        for (int256 e = 0; e <= 4; e++) {
            uint256 bond = hook.curatorAt(1).bond;
            uint256 supply = shares.totalSupply();
            Vm.Log[] memory logs = _rollWithExcess(e);
            assertEq(hook.curatorAt(1).bond, bond);
            (bool slashed,) = _eventFor(logs, SuretyHook.CuratorSlashed.selector, reckless);
            (bool paid,) = _eventFor(logs, SuretyHook.PerformanceFeePaid.selector, reckless);
            assertFalse(slashed, "no slash");
            assertFalse(paid, "no fee");
            assertEq(shares.totalSupply(), supply, "no shares minted");
            vm.revertToState(snap);
        }
    }

    function test_excessOfFive_paysAFeeOfOneWei() public {
        _bootstrap();
        uint256 supply = shares.totalSupply();
        uint256 nav = hook.navAt(hook.markSqrtPrice());
        Vm.Log[] memory logs = _rollWithExcess(5);
        (bool paid, bytes memory data) = _eventFor(logs, SuretyHook.PerformanceFeePaid.selector, reckless);
        assertTrue(paid);
        (uint256 value, uint256 minted) = abi.decode(data, (uint256, uint256));
        assertEq(value, 1, "20% of 5 wei");
        assertEq(minted, FullMath.mulDiv(1, supply, nav - 1), "shares worth that wei, rounded down");
        assertEq(shares.balanceOf(reckless), minted);
        _assertClaimsMatch();
    }

    // ---------------------------------------------------------------- price exactly on a range edge

    function test_priceExactlyOnUpperEdge() public {
        _assertEdge(300);
    }

    function test_priceExactlyOnLowerEdge() public {
        _assertEdge(-300);
    }

    /// Swaps to exactly the reckless curator's edge, where its position holds only one token, and checks valuation,
    /// the breaker and settlement there.
    function _assertEdge(int24 edge) internal {
        _bootstrap();
        PoolSwapTest swapper = new PoolSwapTest(poolManager);
        token0.approve(address(swapper), type(uint256).max);
        token1.approve(address(swapper), type(uint256).max);
        uint160 sqrtEdge = TickMath.getSqrtPriceAtTick(edge);
        vm.warp(vm.getBlockTimestamp() + 60);
        swapper.swap(
            poolKey,
            SwapParams({zeroForOne: edge < 0, amountSpecified: -1_000 ether, sqrtPriceLimitX96: sqrtEdge}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        (uint160 sqrtP,,,) = poolManager.getSlot0(poolId);
        assertEq(sqrtP, sqrtEdge, "the price stops exactly on the edge");
        _assertOneSided(sqrtEdge, edge > 0);

        // A full breaker check at the edge (past its 5-minute maximum age) does not revert.
        vm.warp(vm.getBlockTimestamp() + 5 minutes + 1);
        _swap(edge < 0, 1e9);
        assertEq(hook.lastFullCheck(), vm.getBlockTimestamp(), "the check ran");
        _hold(6 minutes);
        _roll();
        _assertClaimsMatch();
    }

    /// The slice's value is the closed form of a position entirely in one token (token1 at the upper edge, token0 at
    /// the lower), plus its uncollected fees and loose tokens, within 2 wei.
    function _assertOneSided(uint160 sqrtEdge, bool upper) internal view {
        SuretyHook.Curator memory r = hook.curatorAt(1);
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(r.tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(r.tickUpper);
        (, uint256 last0, uint256 last1) =
            poolManager.getPositionInfo(poolId, address(hook), r.tickLower, r.tickUpper, bytes32(uint256(1)));
        (uint256 in0, uint256 in1) = poolManager.getFeeGrowthInside(poolId, r.tickLower, r.tickUpper);
        uint256 extra0 = r.idle0 + ScoreLib.feesOwed(r.liquidity, in0, last0);
        uint256 extra1 = r.idle1 + ScoreLib.feesOwed(r.liquidity, in1, last1);
        uint256 amount0 = upper ? 0 : SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, r.liquidity, false);
        uint256 amount1 = upper ? SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, r.liquidity, false) : 0;
        uint256 expected = ScoreLib.value(amount0 + extra0, amount1 + extra1, sqrtEdge);
        assertApproxEqAbs(hook.sliceValue(1, sqrtEdge), expected, 2, "one-token closed form");
    }
}
