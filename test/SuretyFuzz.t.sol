// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {SuretyBase} from "./utils/SuretyBase.sol";
import {SuretyHook} from "../src/SuretyHook.sol";
import {ScoreLib} from "../src/libraries/ScoreLib.sol";
import {SuretyMath} from "../src/libraries/SuretyMath.sol";

/// @notice M6 fuzz tests for rounding. Bunni lost about $8.4M to a rounding flaw in a v4 hook, so every share and
///         amount calculation here rounds in the vault's favour, and these tests hold it to that.
contract SuretyFuzzTest is SuretyBase {
    using StateLibrary for IPoolManager;

    /// Deposit any amounts, then withdraw every share. With no trading in between, the depositor never gets back
    /// more than it put in, and loses at most dust.
    function testFuzz_depositThenWithdraw_neverReturnsMore(uint256 a0, uint256 a1) public {
        a0 = bound(a0, 0, 100_000 ether);
        a1 = bound(a1, 0, 100_000 ether);
        vm.assume(a0 + a1 >= 1e6);
        _bootstrap(); // capital above the curators' caps goes to the full-range anchor

        uint256 depId = hook.openBatch();
        _deposit(alice, a0, a1);
        _roll();
        vm.prank(alice);
        (uint256 got,,) = hook.claim(depId);

        uint256 wId = hook.openBatch();
        vm.prank(alice);
        hook.requestWithdraw(got);
        _roll();
        vm.prank(alice);
        (, uint256 out0, uint256 out1) = hook.claim(wId);

        // No swaps happened, so the price is still exactly 1 and value is just the sum of both tokens.
        assertLe(out0 + out1, a0 + a1, "never more than was deposited");
        assertGe(out0 + out1 + 100, (a0 + a1) - (a0 + a1) / 1e9, "loses at most dust");
        _assertClaimsMatch();
    }

    /// Any valid range change only moves the curator's own liquidity: total value is unchanged and no tokens leave.
    function testFuzz_setRange_isValueNeutral(int256 centreSteps, uint256 halfWidthSteps) public {
        _bootstrap();
        int24 centre = int24(bound(centreSteps, -15, 15)) * SPACING;
        int24 half = int24(int256(bound(halfWidthSteps, 5, 50))) * SPACING;
        uint256 navBefore = hook.totalValue();
        uint256 erc0 = token0.balanceOf(address(hook));
        uint256 erc1 = token1.balanceOf(address(hook));

        vm.prank(careful);
        hook.setRange(centre - half, centre + half);

        assertApproxEqAbs(hook.totalValue(), navBefore, 20, "value unchanged by a range move");
        assertEq(token0.balanceOf(address(hook)), erc0, "no tokens left the hook");
        assertEq(token1.balanceOf(address(hook)), erc1);
        _assertClaimsMatch();
    }

    /// Any (tickLower, tickUpper): setRange succeeds exactly when every guardrail holds, and otherwise reverts with
    /// the error for the first rule broken. Half the runs use ticks snapped to the spacing so both outcomes occur.
    function testFuzz_setRange_guardrails(int256 a, int256 b, bool snap) public {
        int24 tl;
        int24 tu;
        if (snap) {
            tl = int24(bound(a, -40, 40)) * SPACING;
            tu = int24(bound(b, -40, 40)) * SPACING;
        } else {
            tl = int24(bound(a, type(int24).min, type(int24).max));
            tu = int24(bound(b, type(int24).min, type(int24).max));
        }
        vm.startPrank(careful);
        hook.registerCurator(5 ether);

        bool invalid = tl >= tu || tl % SPACING != 0 || tu % SPACING != 0 || tl < TickMath.minUsableTick(SPACING)
            || tu > TickMath.maxUsableTick(SPACING) || tu - tl < 10 * SPACING;
        int256 centre = (int256(tl) + int256(tu)) / 2; // the TWAP tick is 0: nothing has traded yet
        if (invalid) {
            vm.expectRevert(SuretyHook.InvalidRange.selector);
        } else if (centre > 1000 || centre < -1000) {
            vm.expectRevert(SuretyHook.RangeTooFar.selector);
        }
        hook.setRange(tl, tu);
        vm.stopPrank();
        if (!invalid && centre <= 1000 && centre >= -1000) {
            assertEq(hook.curatorAt(0).tickLower, tl);
            assertEq(hook.curatorAt(0).tickUpper, tu);
        }
    }

    /// The rounding check again, but after the price has moved and settled somewhere other than 1. Once the price
    /// has settled, nothing trades while the deposit sits in the vault, so no fees blur the result.
    /// Deposits are valued at the TWAP tick, a whole tick, while tokens leave the pool at the exact spot price, which
    /// sits slightly inside a tick. That leaves a sub-tick valuation error of about 1e-8 of the amount, in either
    /// direction. The bound allows 1e-7: anything larger would be a real leak.
    /// forge-config: default.fuzz.runs = 48
    function testFuzz_depositThenWithdraw_afterPriceMove(uint256 a0, uint256 a1, uint256 shock, bool down) public {
        a0 = bound(a0, 0, 1_000 ether);
        a1 = bound(a1, 0, 1_000 ether);
        vm.assume(a0 + a1 >= 1e9);
        shock = bound(shock, 1 ether, 40 ether);
        _bootstrap();
        vm.warp(vm.getBlockTimestamp() + 60);
        _swap(down, shock);
        _hold(6 minutes);
        _rollHeld(); // two settlements so the epoch mark reflects the new price
        _rollHeld();

        uint256 depId = hook.openBatch();
        _deposit(alice, a0, a1);
        _roll(); // no swaps from here on: spot and TWAP already agree
        vm.prank(alice);
        (uint256 got,,) = hook.claim(depId);
        uint256 wId = hook.openBatch();
        vm.prank(alice);
        hook.requestWithdraw(got);
        _roll();
        vm.prank(alice);
        (, uint256 o0, uint256 o1) = hook.claim(wId);

        uint160 px = SuretyMath.sqrtAtTick(hook.twapTick(5 minutes));
        uint256 valueIn = ScoreLib.value(a0, a1, px);
        uint256 valueOut = ScoreLib.value(o0, o1, px);
        assertLe(valueOut, valueIn + valueIn / 1e7 + 1e6, "never more than went in, beyond sub-tick dust");
        assertGe(valueOut + valueIn / 1e7 + 1e6, valueIn, "and never less, beyond sub-tick dust");
        _assertClaimsMatch();
    }

    /// For any bond and any price move, each curator loses exactly min(shortfall, bond), and the reward pool grows by
    /// its share of that. A large move can trip the breaker first, so frozen curators are scored here too.
    function testFuzz_slash_isMinOfShortfallAndBond(uint256 bond, uint256 shock, bool down) public {
        bond = bound(bond, 1 ether, 30 ether);
        shock = bound(shock, 1e15, 60 ether);
        hook.setMaxSettleReward(0); // so settle() doesn't pay the slash's reward share out in the same step
        _deposit(alice, 100 ether, 100 ether);
        _register(careful, 20 ether, -6000, 6000);
        _register(reckless, bond, -300, 300);
        _roll();

        _swap(down, shock);
        _hold(6 minutes); // the short TWAP catches up, so settle()'s spot check passes
        uint256[2] memory before = [hook.curatorAt(0).bond, hook.curatorAt(1).bond];
        uint256 poolBefore = hook.rewardPool();
        _roll();

        uint256 rewarded;
        for (uint8 i; i < 2; i++) {
            SuretyHook.Curator memory c = hook.curatorAt(i);
            uint256 taken = before[i] - c.bond;
            if (c.lastExcess >= 0) {
                assertEq(taken, 0, "no shortfall, no slash");
            } else {
                uint256 shortfall = uint256(-c.lastExcess);
                assertEq(taken, shortfall < before[i] ? shortfall : before[i], "slash = min(shortfall, bond)");
            }
            rewarded += taken * defaultConfig().settleRewardBps / 10_000;
        }
        assertEq(hook.rewardPool() - poolBefore, rewarded, "the reward pool takes its share of each slash");
        _assertClaimsMatch();
    }

    /// For any swap, from inside the curators' ranges to well outside them, the benchmark's fee growth rises by the
    /// pool's growth or by what the same fee would cause in a pool as deep as the whole vault, whichever is less.
    function testFuzz_benchGrowth_cappedPerSwap(uint256 amount, bool zeroForOne, uint256 startSteps) public {
        _deposit(alice, 100 ether, 100 ether);
        _register(careful, 20 ether, -300, 300);
        _register(reckless, 20 ether, -300, 300);
        _roll();
        int24 start = -30 * int24(int256(bound(startSteps, 0, 40))); // tick 0 down to -1200
        if (start != 0) _swapTo(_priceLimitSwapper(), start);
        amount = bound(amount, 1e9, 30 ether);

        MockERC20 paid = zeroForOne ? token0 : token1;
        uint256 held = paid.balanceOf(address(this));
        (uint256 depth, uint256 thin0, uint256 thin1) = hook.thinFees();
        (uint256 g0, uint256 g1) = poolManager.getFeeGrowthGlobals(poolId);
        _swap(zeroForOne, amount);
        uint256 fee = ((held - paid.balanceOf(address(this))) * FEE + 1e6 - 1) / 1e6;
        (, uint256 after0, uint256 after1) = hook.thinFees();
        (uint256 h0, uint256 h1) = poolManager.getFeeGrowthGlobals(poolId);

        uint256 grown = zeroForOne ? h0 - g0 : h1 - g1;
        uint256 leftOut = zeroForOne ? after0 - thin0 : after1 - thin1;
        uint256 cap = FullMath.mulDivRoundingUp(fee, 1 << 128, depth);
        assertGt(depth, 0);
        assertGt(grown, 0, "the swap paid a fee");
        assertEq(grown - leftOut, grown < cap ? grown : cap, "the benchmark counts min(growth, cap)");
        assertEq(zeroForOne ? after1 - thin1 : after0 - thin0, 0, "the other token's growth is untouched");
    }

    function _rollHeld() internal {
        vm.warp(hook.epochEnd());
        _hold(1 minutes);
        vm.prank(keeper);
        hook.settle();
    }
}
