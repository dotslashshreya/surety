// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {IPoolManager, SwapParams, ModifyLiquidityParams} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {Constants} from "@uniswap/v4-core/test/utils/Constants.sol";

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

        GuardSnap memory s = _guardBefore(zeroForOne);
        _swap(zeroForOne, amount);
        _assertGuarded(s);
    }

    /// The same cap for the other kinds of swap: exact output, and exact input stopped early by a price limit 1 to 1200
    /// ticks away (a partial fill). The fee the guard assumes is computed from what was actually paid in. Exact output
    /// asks for at most 5 ether: below the curators' ranges only the anchor's ~10 ether of token1 is left, and asking
    /// for all of it would push the price to the end of the range and overflow the PoolManager's input amount.
    function testFuzz_benchGrowth_cappedForExactOutputAndPartialFills(
        uint256 amount,
        bool zeroForOne,
        uint256 startSteps,
        bool exactOut,
        uint256 limitTicks
    ) public {
        _deposit(alice, 100 ether, 100 ether);
        _register(careful, 20 ether, -300, 300);
        _register(reckless, 20 ether, -300, 300);
        _roll();
        PoolSwapTest swapper = _priceLimitSwapper();
        int24 start = -30 * int24(int256(bound(startSteps, 0, 40)));
        if (start != 0) _swapTo(swapper, start);

        SwapParams memory p;
        p.zeroForOne = zeroForOne;
        if (exactOut) {
            p.amountSpecified = int256(bound(amount, 1e9, 5 ether));
            p.sqrtPriceLimitX96 = zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        } else {
            int24 here = TickMath.getTickAtSqrtPrice(_spot());
            int24 away = int24(int256(bound(limitTicks, 1, 1200)));
            p.amountSpecified = -int256(bound(amount, 1e9, 30 ether));
            p.sqrtPriceLimitX96 = TickMath.getSqrtPriceAtTick(zeroForOne ? here - away : here + away);
        }
        GuardSnap memory s = _guardBefore(zeroForOne);
        swapper.swap(poolKey, p, PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
        _assertGuarded(s);
    }

    // ---------------------------------------------------------------- value: settle, other holders, fees, deposits

    /// settle() moves liquidity and processes the queue but never trades, so spot is the same before and after it, and
    /// at spot nothing it does creates or destroys value: the vault after is the vault before, plus deposits, minus
    /// withdrawals, plus the depositors' part of any slash. Half the runs score the epoch in a swap first, so settle()
    /// only reallocates; the other half score it inside settle().
    /// forge-config: default.fuzz.runs = 64
    function testFuzz_settle_neitherCreatesNorDestroysValue(
        uint256 a0,
        uint256 a1,
        uint256 pct,
        uint256 shock,
        bool down,
        bool scoreInSwap
    ) public {
        _bootstrap();
        _joinAs(bob, 50 ether, 50 ether);
        vm.warp(vm.getBlockTimestamp() + 60);
        _swap(down, bound(shock, 1e9, 40 ether));
        _hold(6 minutes);

        uint256 id = hook.openBatch();
        a0 = bound(a0, 0, 100 ether);
        a1 = bound(a1, 0, 100 ether);
        if (a0 + a1 > 0) _deposit(alice, a0, a1);
        uint256 w = shares.balanceOf(bob) * bound(pct, 0, 100) / 100;
        if (w > 0) {
            vm.prank(bob);
            hook.requestWithdraw(w);
        }

        vm.warp(hook.epochEnd());
        if (scoreInSwap) _swap(!down, 1e12);
        uint160 spot = _spot();
        uint256 expected = hook.navAt(spot);
        uint256[2] memory bonds = [hook.curatorAt(0).bond, hook.curatorAt(1).bond];
        vm.prank(keeper);
        hook.settle();

        assertEq(_spot(), spot, "settle never trades");
        for (uint8 i; i < 2; i++) {
            uint256 slash = bonds[i] - hook.curatorAt(i).bond;
            expected += slash - slash * 500 / 10_000; // the other 5% funds settle rewards
        }
        SuretyHook.Batch memory b = hook.batchAt(id);
        assertEq(b.processed, a0 + a1 + w > 0, "the batch was processed");
        expected += ScoreLib.value(b.dep0, b.dep1, spot);
        expected -= ScoreLib.value(b.out0, b.out1, spot);
        assertApproxEqAbs(hook.navAt(spot), expected, 10_000, "value after = value before + in - out");
        _assertClaimsMatch();
    }

    /// Other depositors coming and going never lowers what your shares are worth. Bob deposits any mix and withdraws
    /// any part of his shares; alice does nothing. The price sits exactly on a tick away from 1, so the batch price
    /// (the 5-minute TWAP) is exactly spot. Valued there, alice's shares are worth at least what they are worth after
    /// the same epoch without bob.
    function testFuzz_othersComingAndGoing_neverLowersYourShareValue(
        uint256 a0,
        uint256 a1,
        uint256 pct,
        int256 steps
    ) public {
        _bootstrap();
        _joinAs(bob, 50 ether, 50 ether);
        // Ticks that are 17 above a multiple of 60 are never a position's edge, so the swap stops exactly there.
        int24 t = int24(bound(steps, -20, 20)) * SPACING + 17;
        vm.warp(vm.getBlockTimestamp() + 60);
        _swapTo(_priceLimitSwapper(), t);
        assertEq(_tick(), t);
        uint160 px = TickMath.getSqrtPriceAtTick(t);

        uint256 snap = vm.snapshotState();
        _roll();
        uint256 alone = _shareValue(alice, px);
        vm.revertToState(snap);

        uint256 id = hook.openBatch();
        a0 = bound(a0, 0, 200 ether);
        a1 = bound(a1, 0, 200 ether);
        if (a0 + a1 > 0) _deposit(bob, a0, a1);
        uint256 w = shares.balanceOf(bob) * bound(pct, 0, 100) / 100;
        if (w > 0) {
            vm.prank(bob);
            hook.requestWithdraw(w);
        }
        _roll();
        if (a0 + a1 + w > 0) assertEq(hook.batchAt(id).sqrtPrice, px, "the batch was priced exactly at spot");
        assertGe(_shareValue(alice, px) + 100, alone, "bob's batch cost alice nothing");
        _assertClaimsMatch();
    }

    /// For any gain, the performance fee is paid as new shares worth exactly φ = 20% of it, to within rounding, so the
    /// curator gets its fee and the other holders give up no more than that. Both curators may gain.
    function testFuzz_performanceFee_isWorthExactlyTheFee(uint256 gain, uint256 gain2) public {
        _bootstrap();
        uint160 mark = hook.markSqrtPrice();
        uint256 v0 = hook.sliceValue(0, mark);
        uint256 v1 = hook.sliceValue(1, mark);
        gain2 = bound(gain2, 0, v0 - 1);
        gain = bound(gain, 5, v1 - 1); // 5 wei is the smallest gain that pays a fee
        // With no trading the price stays put and no fees accrue, so each benchmark is exactly its starting value.
        hook.setV0(0, v0 - gain2);
        hook.setV0(1, v1 - gain);
        uint256 supply = shares.totalSupply();
        uint256 held = shares.balanceOf(alice);

        vm.recordLogs();
        _roll();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(hook.curatorAt(1).lastExcess, int256(gain), "scored with exactly this gain");
        (bool found, bytes memory data) = _eventData(logs, SuretyHook.EpochSettled.selector);
        assertTrue(found);
        (, uint256 nav) = abi.decode(data, (uint160, uint256)); // the value the fees were priced against

        uint256 after_ = shares.totalSupply();
        uint256 fee0 = gain2 * 2000 / 10_000;
        uint256 fee1 = gain * 2000 / 10_000;
        _assertFeeShares(logs, careful, fee0, nav, after_);
        _assertFeeShares(logs, reckless, fee1, nav, after_);
        uint256 lost = FullMath.mulDiv(nav, held, supply) - FullMath.mulDiv(nav, held, after_);
        assertLe(lost, fee0 + fee1 + 1, "alice gives up no more than the fees");
    }

    /// @dev `curator` was paid `fee` (20% of its gain) in new shares worth that much at `nav`, to within rounding.
    function _assertFeeShares(Vm.Log[] memory logs, address curator, uint256 fee, uint256 nav, uint256 supply)
        internal
        view
    {
        (bool paid, bytes memory d) = _eventFor(logs, SuretyHook.PerformanceFeePaid.selector, curator);
        assertEq(paid, fee > 0);
        if (!paid) return;
        (uint256 value, uint256 s) = abi.decode(d, (uint256, uint256));
        assertEq(value, fee, "the fee is 20% of the gain");
        assertEq(shares.balanceOf(curator), s);
        uint256 worth = FullMath.mulDiv(nav, s, supply);
        assertLe(worth, fee + 1, "the new shares are worth no more than the fee");
        assertGe(worth + 3, fee, "and no less, to within rounding");
    }

    /// The price wanders through the epoch: one to four swaps, either way, of any size, at any time. A deposit of any
    /// mix is priced at the 5-minute TWAP when settle() runs, not at the epoch's average, so its shares are worth what
    /// went in at that price: never more, and not meaningfully less.
    /// forge-config: default.fuzz.runs = 64
    function testFuzz_depositPricing_followsTheShortTwapAfterAnyPath(uint256 seed, uint256 a0, uint256 a1) public {
        a0 = bound(a0, 0, 50 ether);
        a1 = bound(a1, 0, 50 ether);
        vm.assume(a0 + a1 >= 1e9);
        _bootstrap();
        uint256 id = hook.openBatch();
        _deposit(bob, a0, a1);

        uint256 n = 1 + seed % 4;
        for (uint256 i; i < n; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 left = hook.epochEnd() - vm.getBlockTimestamp();
            if (left < 3) break;
            vm.warp(vm.getBlockTimestamp() + 1 + r % (left - 2));
            _swap(r >> 255 == 1, bound(r >> 8, 1 ether, 40 ether));
        }
        vm.warp(hook.epochEnd());
        _hold(6 minutes); // the first swap scores the epoch; the TWAP settles on wherever the path ended
        vm.prank(keeper);
        hook.settle();
        vm.prank(bob);
        hook.claim(id);

        uint160 px = hook.batchAt(id).sqrtPrice;
        uint256 fair = ScoreLib.value(a0, a1, px);
        uint256 got = _shareValue(bob, px);
        assertLe(got, fair + fair / 1e5 + 1e6, "worth no more than the deposit at the 5-minute TWAP");
        assertGe(got + fair / 1e5 + 1e6, fair, "and the depositor isn't short-changed");
        _assertClaimsMatch();
    }

    /// Several depositors in one batch, after a price move: each gets shares in proportion to the value it put in at
    /// the batch price, those shares are worth that value, and together they never exceed what the batch minted.
    function testFuzz_batchOfDepositors_getProportionalShares(uint256[6] memory amounts, uint256 shock, bool down)
        public
    {
        _bootstrap();
        shock = bound(shock, 0, 30 ether);
        if (shock > 0) {
            vm.warp(vm.getBlockTimestamp() + 60);
            _swap(down, shock);
        }
        address[3] memory who = [bob, _freshUser("carol"), _freshUser("dave")];
        uint256[3] memory a0;
        uint256[3] memory a1;
        uint256 id = hook.openBatch();
        for (uint256 i; i < 3; i++) {
            a0[i] = bound(amounts[2 * i], 0, 30 ether);
            a1[i] = bound(amounts[2 * i + 1], i == 0 ? 1e9 : 0, 30 ether); // at least one deposit
            if (a0[i] + a1[i] == 0) continue;
            vm.startPrank(who[i]);
            token0.approve(address(hook), type(uint256).max);
            token1.approve(address(hook), type(uint256).max);
            hook.deposit(a0[i], a1[i]);
            vm.stopPrank();
        }
        _settleHeld();

        uint256 total;
        for (uint256 i; i < 3; i++) {
            if (a0[i] + a1[i] == 0) continue;
            total += _claimProportional(who[i], id, a0[i], a1[i]);
        }
        uint256 minted = hook.batchAt(id).sharesMinted;
        assertLe(total, minted, "never more than the batch minted");
        assertLe(minted - total, 6, "at most rounding dust left over");
        _assertClaimsMatch();
    }

    /// @dev `who` claims its deposit of (a0, a1) from batch `id`: shares in proportion to the value it put in at the
    ///      batch price, worth that value.
    function _claimProportional(address who, uint256 id, uint256 a0, uint256 a1) internal returns (uint256 got) {
        SuretyHook.Batch memory b = hook.batchAt(id);
        uint256 value = ScoreLib.value(a0, a1, b.sqrtPrice);
        vm.prank(who);
        (got,,) = hook.claim(id);
        uint256 batchValue = ScoreLib.value(b.dep0, b.dep1, b.sqrtPrice);
        assertEq(got, FullMath.mulDiv(b.sharesMinted, value, batchValue), "in proportion to value put in");
        assertApproxEqAbs(_shareValue(who, b.sqrtPrice), value, value / 1e5 + 1e6, "worth what went in");
    }

    // ---------------------------------------------------------------- valuation against a real pool

    /// The hook values every slice with SuretyMath.livePositionValue: the position's tokens at a price plus the fees it
    /// hasn't collected. In a plain pool with no hook, for any range, size and price (inside the range, below it or
    /// above it), removing the position pays out exactly those tokens.
    function testFuzz_positionValue_matchesWhatThePoolPaysOut(
        int256 lowerSteps,
        uint256 widthSteps,
        uint256 liquidity,
        int256 via1,
        int256 via2,
        int256 end
    ) public {
        PoolModifyLiquidityTest lp = new PoolModifyLiquidityTest(poolManager);
        token0.approve(address(lp), type(uint256).max);
        token1.approve(address(lp), type(uint256).max);
        PoolSwapTest swapper = _priceLimitSwapper();
        PoolKey memory key = PoolKey(currency0, currency1, FEE, SPACING, IHooks(address(0)));
        PoolId id = key.toId();
        poolManager.initialize(key, Constants.SQRT_PRICE_1_1);
        lp.modifyLiquidity(
            key, ModifyLiquidityParams(TickMath.minUsableTick(SPACING), TickMath.maxUsableTick(SPACING), 100 ether, bytes32(0)), ""
        );

        int24 tl = int24(bound(lowerSteps, -200, 200)) * SPACING;
        int24 tu = tl + int24(int256(bound(widthSteps, 1, 100))) * SPACING;
        int256 liq = int256(bound(liquidity, 1e3, 1e22));
        bytes32 salt = bytes32(uint256(7));
        lp.modifyLiquidity(key, ModifyLiquidityParams(tl, tu, liq, salt), "");

        // Trade through the range so it earns fees, then stop anywhere.
        _swapKeyTo(swapper, key, int24(bound(via1, tl - 600, tu + 600)));
        _swapKeyTo(swapper, key, int24(bound(via2, tl - 600, tu + 600)));
        _swapKeyTo(swapper, key, int24(bound(end, -100_000, 100_000)));

        (uint160 sqrtP,,,) = poolManager.getSlot0(id);
        uint256 valued = SuretyMath.livePositionValue(poolManager, id, address(lp), tl, tu, salt, 0, 0, sqrtP);
        (uint128 l, uint256 last0, uint256 last1) = poolManager.getPositionInfo(id, address(lp), tl, tu, salt);
        (uint256 in0, uint256 in1) = poolManager.getFeeGrowthInside(id, tl, tu);
        (uint256 p0, uint256 p1) = ScoreLib.amountsForLiquidity(
            sqrtP, TickMath.getSqrtPriceAtTick(tl), TickMath.getSqrtPriceAtTick(tu), l
        );
        uint256 owed0 = p0 + ScoreLib.feesOwed(l, in0, last0);
        uint256 owed1 = p1 + ScoreLib.feesOwed(l, in1, last1);

        BalanceDelta out = lp.modifyLiquidity(key, ModifyLiquidityParams(tl, tu, -liq, salt), "");
        assertEq(uint256(uint128(out.amount0())), owed0, "token0 paid out");
        assertEq(uint256(uint128(out.amount1())), owed1, "token1 paid out");
        assertEq(ScoreLib.value(owed0, owed1, sqrtP), valued, "valued at exactly what it pays out");
    }

    /// @dev `who` deposits and, one settlement later, holds the shares.
    function _joinAs(address who, uint256 a0, uint256 a1) internal {
        uint256 id = hook.openBatch();
        _deposit(who, a0, a1);
        _roll();
        vm.prank(who);
        hook.claim(id);
    }

    function _rollHeld() internal {
        vm.warp(hook.epochEnd());
        _hold(1 minutes);
        vm.prank(keeper);
        hook.settle();
    }
}
