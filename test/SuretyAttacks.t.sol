// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Constants} from "@uniswap/v4-core/test/utils/Constants.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolDonateTest} from "@uniswap/v4-core/src/test/PoolDonateTest.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";

import {SuretyBase} from "./utils/SuretyBase.sol";
import {SuretyHook} from "../src/SuretyHook.sol";
import {ScoreLib} from "../src/libraries/ScoreLib.sol";
import {SuretyMath} from "../src/libraries/SuretyMath.sol";

/// @notice M6 attack tests. Each one ends with the attacker no better off, asserted on balances.
///         The breaker push (griefing) attack is in SuretyBreaker.t.sol.
contract SuretyAttacksTest is SuretyBase {
    using StateLibrary for IPoolManager;

    // ---------------------------------------------------------------- helpers


    function _shortTwapPrice() internal view returns (uint160) {
        return SuretyMath.sqrtAtTick(hook.twapTick(5 minutes));
    }

    /// @dev What `who` holds, in token1, at `sqrtP`: wallet tokens plus vault shares.
    function _wealth(address who, uint160 sqrtP) internal view returns (uint256) {
        uint256 w = ScoreLib.value(token0.balanceOf(who), token1.balanceOf(who), sqrtP);
        uint256 s = shares.balanceOf(who);
        if (s > 0) w += hook.navAt(sqrtP) * s / shares.totalSupply();
        return w;
    }

    function _swapAs(address who, bool zeroForOne, uint256 amountIn) internal {
        vm.startPrank(who);
        swapRouter.swapExactTokensForTokens({
            amountIn: amountIn,
            amountOutMin: 0,
            zeroForOne: zeroForOne,
            poolKey: poolKey,
            hookData: Constants.ZERO_BYTES,
            receiver: who,
            deadline: vm.getBlockTimestamp() + 1
        });
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- inflation by donation

    /// The ERC-4626 inflation attack. An attacker shrinks the share supply to one share, then donates to the pool,
    /// which raises the value of that share. The next deposit's shares round down, ideally to zero, and the attacker
    /// redeems the victim's money. The pool refuses donations, and the dead shares stay as a second line.
    function test_inflation_donationCannotStealDeposit() public {
        _register(careful, 20 ether, -6000, 6000);
        PoolDonateTest donor = new PoolDonateTest(poolManager);
        vm.startPrank(bob);
        token0.approve(address(donor), type(uint256).max);
        token1.approve(address(donor), type(uint256).max);
        vm.stopPrank();
        uint256 bob0 = token0.balanceOf(bob);
        uint256 bob1 = token1.balanceOf(bob);

        // Seed with dust, then withdraw all but one share.
        _deposit(bob, 1e9, 1e9);
        _roll();
        vm.prank(bob);
        hook.claim(1);
        uint256 dust = shares.balanceOf(bob) - 1;
        vm.prank(bob);
        hook.requestWithdraw(dust);
        _roll();
        vm.prank(bob);
        hook.claim(2);
        assertEq(shares.balanceOf(bob), 1, "the attacker holds a single share");
        assertEq(shares.totalSupply(), 1 + 1e6, "but the dead shares keep the supply up");
        assertGt(poolManager.getLiquidity(poolId), 0, "precondition: donate needs liquidity in range");

        uint256 batch = hook.openBatch();
        _deposit(alice, 100 ether, 100 ether);
        vm.prank(bob);
        vm.expectRevert(_hookError(IHooks.beforeDonate.selector, BaseHook.HookNotImplemented.selector));
        donor.donate(poolKey, 1_000 ether, 1_000 ether, Constants.ZERO_BYTES);
        _roll();
        vm.prank(alice);
        hook.claim(batch);

        uint160 px = _shortTwapPrice();
        uint256 deposited = ScoreLib.value(100 ether, 100 ether, px);
        uint256 worth = hook.navAt(px) * shares.balanceOf(alice) / shares.totalSupply();
        assertGe(worth, deposited * 999 / 1000, "the victim keeps at least 99.9% of the deposit");

        // The attacker takes out everything it can and ends no richer than it began.
        uint256 left = shares.balanceOf(bob);
        if (left > 0) {
            uint256 id = hook.openBatch();
            vm.prank(bob);
            hook.requestWithdraw(left);
            _roll();
            vm.prank(bob);
            hook.claim(id);
        }
        assertLe(
            ScoreLib.value(token0.balanceOf(bob), token1.balanceOf(bob), px),
            ScoreLib.value(bob0, bob1, px),
            "the attacker gets back no more than it put in"
        );
        _assertClaimsMatch();
    }

    // ---------------------------------------------------------------- trading in a thin pool

    /// With every curator's range out of the price, only the anchor is in range, so one swap fee raises the pool's fee
    /// growth a lot. Before the benchmark guard, wash trading there added nine times its fees to the curators'
    /// slashes, which go to depositors: profitable for anyone holding more than about 6% of the vault.
    function test_washTradingInThinPool_addsLessThanItCosts() public {
        _washBetween(-3000, -360);
    }

    /// The same with swaps that start just inside a range and cross into the thin part: about seven times before.
    function test_washTradingAcrossARangeEdge_addsLessThanItCosts() public {
        _washBetween(-299, -3000);
    }

    /// The price sits just below both narrow ranges. An attacker trades back and forth between two prices, returns to
    /// where it started, and the epoch ends.
    function _washBetween(int24 a, int24 b) internal {
        _deposit(alice, 100 ether, 100 ether);
        _register(careful, 20 ether, -300, 300);
        _register(reckless, 20 ether, -300, 300);
        _roll();
        PoolSwapTest swapper = _priceLimitSwapper();
        vm.warp(vm.getBlockTimestamp() + 60);
        _swapTo(swapper, -360);
        _hold(6 minutes);

        uint256 snap = vm.snapshotState();
        uint256 quiet = _slashedAtRoll();
        vm.revertToState(snap);

        uint160 px = TickMath.getSqrtPriceAtTick(-360);
        uint256 before = _wealth(address(this), px);
        for (uint256 i; i < 15; i++) {
            _swapTo(swapper, a);
            _swapTo(swapper, b);
        }
        _swapTo(swapper, -360);
        uint256 spent = before - _wealth(address(this), px);
        uint256 attacked = _slashedAtRoll();

        assertGt(attacked, quiet, "the fees still count, capped");
        assertLt(attacked - quiet, spent, "the extra slash is less than what the attacker spent to cause it");
        _assertClaimsMatch();
    }

    function _slashedAtRoll() internal returns (uint256) {
        uint256 bonds = hook.curatorAt(0).bond + hook.curatorAt(1).bond;
        _roll();
        return bonds - hook.curatorAt(0).bond - hook.curatorAt(1).bond;
    }

    // ---------------------------------------------------------------- deposit timing

    /// The price falls late in an epoch, so that epoch's average overvalues token0. An attacker deposits only token0,
    /// hoping it is priced at the stale average. Deposits are priced at the short TWAP when settle() runs, so the
    /// shares it gets are worth what it put in, and no more.
    function test_depositTiming_oneSidedDepositAfterTrendDoesNotPay() public {
        _bootstrap();
        vm.warp(hook.epochEnd() - 7 minutes);
        _swap(true, 80 ether); // the late trend
        _hold(6 minutes);

        uint256 batchId = hook.openBatch();
        _deposit(bob, 20 ether, 0);

        vm.warp(hook.epochEnd());
        _hold(1 minutes); // the first swap scores the epoch; the mark becomes the stale epoch average
        vm.prank(keeper);
        hook.settle();
        vm.prank(bob);
        hook.claim(batchId);

        uint160 px = _shortTwapPrice();
        uint256 fair = ScoreLib.value(20 ether, 0, px);
        uint256 stale = ScoreLib.value(20 ether, 0, hook.markSqrtPrice());
        assertGt(stale, fair * 105 / 100, "the stale mark overvalues the deposit by more than 5%");

        uint256 got = hook.navAt(px) * shares.balanceOf(bob) / shares.totalSupply();
        assertLe(got, fair + fair / 1000, "shares worth no more than the deposit at the fair price");
        assertGe(got, fair - fair / 100, "and the depositor isn't short-changed either");
        _assertClaimsMatch();
    }

    // ---------------------------------------------------------------- wash trading

    /// A curator trades back and forth through its own range to inflate the fees its slice earns. It pays every swap
    /// fee from its own wallet and gets back at most φ = 20% of the excess as a performance fee, so it ends poorer,
    /// and depositors keep the difference.
    function test_washTrading_curatorEndsPoorer() public {
        _bootstrap();
        vm.prank(reckless);
        token0.approve(address(swapRouter), type(uint256).max);
        vm.prank(reckless);
        token1.approve(address(swapRouter), type(uint256).max);

        uint160 p0 = _shortTwapPrice();
        uint256 before = _wealth(reckless, p0);
        uint256 navBefore = hook.navAt(p0);

        for (uint256 i; i < 20; i++) {
            vm.warp(vm.getBlockTimestamp() + 60);
            _swapAs(reckless, i % 2 == 0, 3 ether);
        }
        vm.warp(hook.epochEnd());
        _hold(1 minutes);
        vm.prank(keeper);
        hook.settle();

        uint160 p1 = _shortTwapPrice();
        assertGt(shares.balanceOf(reckless), 0, "the wash volume did earn a performance fee");
        assertLt(_wealth(reckless, p1), before, "but the curator ends poorer than it started");
        assertGt(hook.navAt(p1), navBefore, "and depositors keep the fees it paid");
        _assertClaimsMatch();
    }

    // ---------------------------------------------------------------- boundary push

    /// Pushing the price in the last seconds of an epoch barely moves the score, because P1 is the average over the
    /// whole epoch. The attacker pays fees and price impact for almost nothing.
    function test_boundaryPush_barelyMovesScore_attackerPoorer() public {
        _bootstrap();
        for (uint256 i; i < 10; i++) {
            vm.warp(vm.getBlockTimestamp() + 2 minutes);
            _swap(i % 2 == 0, 2 ether);
        }
        uint256 snap = vm.snapshotState();

        // Honest end of epoch.
        vm.warp(hook.epochEnd());
        _hold(1 minutes);
        vm.prank(keeper);
        hook.settle();
        int256 honest = hook.curatorAt(1).lastExcess;
        uint256 v0 = hook.curatorAt(1).v0;

        // Same epoch, but the attacker pushes the price 12 s before the end and reverses it right after.
        vm.revertToState(snap);
        uint160 pStart = _shortTwapPrice();
        uint256 before = _wealth(address(this), pStart);
        vm.warp(hook.epochEnd() - 12);
        uint256 b0 = token0.balanceOf(address(this));
        _swap(false, 30 ether); // push the price up, buying token0
        uint256 bought = token0.balanceOf(address(this)) - b0;
        vm.warp(hook.epochEnd());
        _swap(true, bought); // reverse: this swap also scores the epoch
        _hold(6 minutes);
        vm.prank(keeper);
        hook.settle();
        int256 pushed = hook.curatorAt(1).lastExcess;

        int256 diff = pushed - honest;
        if (diff < 0) diff = -diff;
        assertLt(uint256(diff), v0 / 200, "score moved by less than 0.5% of the slice");
        assertLt(_wealth(address(this), pStart), before, "the attacker paid for nothing");
        _assertClaimsMatch();
    }

    // ---------------------------------------------------------------- sandwiching the reallocation

    /// To trade against the liquidity settle() is about to add, an attacker must first move the price. settle()
    /// refuses to add liquidity while spot is far from the 5-minute TWAP, so the sandwich never gets its middle.
    function test_sandwichReallocation_blockedBySpotGuard() public {
        _bootstrap();
        _deposit(bob, 20 ether, 20 ether); // gives the next settle() liquidity to add
        vm.warp(hook.epochEnd());
        _hold(1 minutes);
        _swap(true, 80 ether); // front-run leg: more than the 5% band settle() accepts
        vm.prank(keeper);
        vm.expectRevert(SuretyHook.SpotDeviation.selector);
        hook.settle();
    }
}
