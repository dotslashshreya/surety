// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {IPoolManager, SwapParams} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";

import {SuretyBase} from "./utils/SuretyBase.sol";
import {SuretyHook} from "../src/SuretyHook.sol";
import {ScoreLib} from "../src/libraries/ScoreLib.sol";

/// @notice Corners no other test reaches: Uniswap's protocol fee switched on, a long idle gap, prices near the ends of
///         the tick range or a hair inside a range edge, a fee bigger than the vault, an anchor that can't be funded,
///         the share price before any deposit, and a curator frozen on its way out.
contract SuretyCornersTest is SuretyBase {
    using StateLibrary for IPoolManager;

    // ---------------------------------------------------------------- protocol fee

    /// Uniswap's protocol fee switched on at its maximum: 0.1% of every swap, taken before the 0.3% LP fee. The books
    /// still balance and everyone can still leave. The benchmark guard still caps each swap: it assumes the full 0.3%
    /// of what was paid in reaches the pool's liquidity, slightly more than now does, so its cap stays an upper bound.
    function test_protocolFeeOn_booksBalance_andTheGuardStillCaps() public {
        vm.prank(address(0x4444)); // the PoolManager's owner in these tests
        poolManager.setProtocolFeeController(address(this));
        poolManager.setProtocolFee(poolKey, 1000 | (1000 << 12));

        _deposit(alice, 100 ether, 100 ether);
        _register(careful, 20 ether, -300, 300);
        _register(reckless, 20 ether, -300, 300);
        _roll();
        vm.prank(alice);
        hook.claim(1);

        // Trade where only the anchor is in range, so there is growth for the guard to leave out.
        PoolSwapTest swapper = _priceLimitSwapper();
        vm.warp(vm.getBlockTimestamp() + 60);
        _swapTo(swapper, -360);
        for (uint256 i; i < 6; i++) {
            int24 to = i % 2 == 0 ? int24(-3000) : int24(-360);
            GuardSnap memory s = _guardBefore(TickMath.getSqrtPriceAtTick(to) < _spot());
            _swapTo(swapper, to);
            _assertGuarded(s);
        }
        assertGt(poolManager.protocolFeesAccrued(currency0), 0, "the protocol took its fee");
        assertGt(poolManager.protocolFeesAccrued(currency1), 0);
        (, uint256 thin0, uint256 thin1) = hook.thinFees();
        assertGt(thin0 + thin1, 0, "the guard left growth out");

        _settleHeld(); // scores (and slashes) the epoch, then reallocates
        _assertClaimsMatch();
        address[] memory who = new address[](1);
        who[0] = alice;
        _withdrawAllChecked(who);
        _assertClaimsMatch();
        assertLe(token0.balanceOf(address(hook)) + token1.balanceOf(address(hook)), 10, "nothing left behind");
    }

    // ---------------------------------------------------------------- long idle gap

    /// Nobody touches the pool for five epochs after one ends. The next settle() scores only the epoch that was due,
    /// exactly as it would have been scored on time (the price can't move without a swap, and a swap would have scored
    /// it), and the clock restarts from then: one epoch, not six. The epochs after run normally.
    function test_longIdleGap_scoresOneEpochAsIfOnTime_thenRestartsTheClock() public {
        _bootstrap();
        vm.warp(vm.getBlockTimestamp() + 60);
        _swap(true, 10 ether);
        _hold(6 minutes);
        uint64 id = hook.epochId();
        uint32 due = hook.epochEnd();

        uint256 snap = vm.snapshotState();
        vm.warp(due);
        vm.recordLogs();
        vm.prank(keeper);
        hook.settle();
        bytes32 onTime = _scoring(vm.getRecordedLogs());
        uint256 navOnTime = hook.totalValue();
        vm.revertToState(snap);

        vm.warp(uint256(due) + 5 * EPOCH + 17);
        vm.recordLogs();
        vm.prank(keeper);
        hook.settle();
        assertEq(_scoring(vm.getRecordedLogs()), onTime, "scored exactly as on time");
        assertEq(hook.totalValue(), navOnTime);
        assertEq(hook.epochId(), id + 1, "one epoch scored, not six");
        assertEq(uint256(hook.epochStart()), vm.getBlockTimestamp(), "the next epoch starts now");
        assertEq(uint256(hook.epochEnd()), vm.getBlockTimestamp() + EPOCH);

        vm.warp(vm.getBlockTimestamp() + 60);
        _swap(false, 5 ether);
        _hold(6 minutes);
        _settleHeld();
        assertEq(hook.epochId(), id + 2);
        _assertClaimsMatch();
    }

    /// @dev A hash of every scoring event in `logs`: scores, slashes, fees, freezes, and the epoch's mark and value.
    function _scoring(Vm.Log[] memory logs) internal pure returns (bytes32 h) {
        for (uint256 i; i < logs.length; i++) {
            bytes32 t = logs[i].topics[0];
            if (
                t == SuretyHook.CuratorScored.selector || t == SuretyHook.CuratorSlashed.selector
                    || t == SuretyHook.PerformanceFeePaid.selector || t == SuretyHook.CuratorFrozen.selector
                    || t == SuretyHook.EpochSettled.selector
            ) h = keccak256(abi.encode(h, logs[i].topics, logs[i].data));
        }
        assert(h != bytes32(0));
    }

    // ---------------------------------------------------------------- extreme prices

    function test_priceNearTheTopOfTheTickRange_vaultKeepsWorking() public {
        _atExtreme(860_000);
    }

    function test_priceNearTheBottomOfTheTickRange_vaultKeepsWorking() public {
        _atExtreme(-860_000);
    }

    /// The price is pushed most of the way to the end of the tick range (a price of about 1e37 or 1e-37) and held there.
    /// Valuing slices, the breaker, scoring, reallocating, a curator re-arming there, a deposit and a full withdrawal
    /// must all work without overflowing or reverting, with the books balanced at every step. Then the price comes
    /// back and the vault carries on.
    function _atExtreme(int24 target) internal {
        _bootstrap();
        token0.mint(address(this), 1e38);
        token1.mint(address(this), 1e38);
        PoolSwapTest swapper = _priceLimitSwapper();
        bool down = target < 0;

        vm.warp(vm.getBlockTimestamp() + 60);
        _push(swapper, target);
        assertEq(_tick(), target);
        // Hold it there: with no swaps the TWAP carries the last tick forward. A tiny swap further the same way then
        // runs the breaker, which values every slice out there.
        vm.warp(vm.getBlockTimestamp() + 6 minutes);
        _nudge(swapper, down);
        assertTrue(hook.curatorAt(0).frozen && hook.curatorAt(1).frozen, "both slices frozen out there");
        _assertClaimsMatch();

        // Score and reallocate at the extreme.
        vm.warp(hook.epochEnd());
        vm.prank(keeper);
        hook.settle();
        _assertClaimsMatch();

        // A curator re-arms right there, with its range on the side of the price that its token can fund; a depositor
        // joins and alice leaves, all in one settlement.
        int24 c = (target / SPACING) * SPACING;
        vm.startPrank(careful);
        hook.topUpBond(20 ether);
        hook.setRange(down ? c + 300 : c - 900, down ? c + 900 : c - 300);
        vm.stopPrank();
        uint256 id = hook.openBatch();
        _deposit(bob, 100 ether, 100 ether);
        uint256 all = shares.balanceOf(alice);
        vm.prank(alice);
        hook.requestWithdraw(all);
        vm.warp(hook.epochEnd());
        vm.prank(keeper);
        hook.settle();
        vm.prank(alice);
        (, uint256 o0, uint256 o1) = hook.claim(id);
        assertGt(down ? o0 : o1, 0, "alice got her share");
        vm.prank(bob);
        (uint256 got,,) = hook.claim(id);
        assertGt(got, 0, "bob got shares");
        _assertClaimsMatch();

        // The price comes back and the vault carries on. (Held by waiting, not by small swaps: after alice left, the
        // little liquidity bought at the extreme is all there is.)
        vm.warp(vm.getBlockTimestamp() + 60);
        _push(swapper, 0);
        vm.warp(hook.epochEnd() + 6 minutes);
        vm.prank(keeper);
        hook.settle();
        _assertClaimsMatch();
    }

    /// @dev Swap to exactly `tick`, with as much as an int128 can carry.
    function _push(PoolSwapTest swapper, int24 tick) internal {
        uint160 limit = TickMath.getSqrtPriceAtTick(tick);
        swapper.swap(
            poolKey,
            SwapParams({zeroForOne: limit < _spot(), amountSpecified: -1e38, sqrtPriceLimitX96: limit}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    /// @dev A 1,000 wei swap further in the same direction: out there it barely moves the price.
    function _nudge(PoolSwapTest swapper, bool down) internal {
        swapper.swap(
            poolKey,
            SwapParams({
                zeroForOne: down,
                amountSpecified: -1000,
                sqrtPriceLimitX96: down ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    /// Someone parks the price exactly one unit above a curator's lower edge just before settle() runs. Sizing that
    /// slice's liquidity must still work: the token1 side of the sum is then enormous, but token0 is what binds.
    function test_priceAHairInsideARangeEdge_settleStillWorks() public {
        _bootstrap();
        _deposit(bob, 50 ether, 50 ether); // capital for settle() to deploy
        PoolSwapTest swapper = _priceLimitSwapper();
        vm.warp(vm.getBlockTimestamp() + 60);
        _swapTo(swapper, -290);
        vm.warp(hook.epochEnd());
        _hold(6 minutes); // scores the epoch; the TWAP settles near -290
        uint160 hair = TickMath.getSqrtPriceAtTick(-300) + 1;
        swapper.swap(
            poolKey,
            SwapParams({zeroForOne: true, amountSpecified: -1_000_000 ether, sqrtPriceLimitX96: hair}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        assertEq(_spot(), hair);
        vm.prank(keeper);
        hook.settle();
        assertGt(hook.curatorAt(1).liquidity, 0, "the slice is back in the pool");
        _assertClaimsMatch();
    }

    // ---------------------------------------------------------------- branches nothing else reaches

    /// A performance fee bigger than the vault can't happen with a sane setting: the fee is at most φ of a slice's own
    /// value, and the slice is part of the vault. The hook doesn't check its settings, though, so with φ = 600% it can.
    /// The hook then pays no fee rather than underflow, which would block every swap after the epoch's end.
    function test_feeBiggerThanTheVault_isSkippedRatherThanReverting() public {
        SuretyHook.Config memory cfg = defaultConfig();
        cfg.perfFeeBps = 60_000;
        _deployHook(cfg, 0x5555);
        _bootstrap();
        hook.setV0(1, hook.sliceValue(1, hook.markSqrtPrice()) / 10); // a gain of 90% of the slice: a fee of 5.4×
        uint256 supply = shares.totalSupply();
        vm.recordLogs();
        _roll();
        assertFalse(_sawEvent(SuretyHook.PerformanceFeePaid.selector), "no fee paid");
        assertEq(shares.totalSupply(), supply, "no shares minted");
        assertGt(hook.curatorAt(1).lastExcess, 0, "the gain was scored");
        vm.warp(vm.getBlockTimestamp() + 60);
        _swap(true, 1 ether); // the pool trades on
        _assertClaimsMatch();
    }

    /// The reserve holds 50 ether of token0 and 3 wei of token1. After the 2 wei held back for rounding, 1 wei of
    /// token1 can't fund any full-range liquidity at this price, so the anchor stays empty and the deposit waits in the
    /// reserve, fully accounted for, instead of reverting.
    function test_anchor_oneWeiOfOneToken_cannotFundIt_depositWaitsIdle() public {
        _swapTo(_priceLimitSwapper(), 617); // nothing in the pool yet: the price just moves
        _deposit(alice, 50 ether, 3);
        _roll();
        assertEq(hook.anchorLiquidity(), 0, "no liquidity bought with 1 wei");
        assertEq(hook.reserve0(), 50 ether);
        assertEq(hook.reserve1(), 3);
        vm.prank(alice);
        (uint256 got,,) = hook.claim(1);
        assertEq(got, ScoreLib.value(50 ether, 3, hook.batchAt(1).sqrtPrice), "first deposit: a share per unit of value");
        _assertClaimsMatch();
    }

    /// Before anyone deposits there are no shares: the share price reads exactly 1 and the vault is worth nothing.
    /// Bonds posted by curators are not the vault's.
    function test_sharePrice_beforeAnyDeposit_isOne() public {
        _register(careful, 20 ether, -600, 600);
        (uint64 id, uint64 endsAt, uint256 price) = hook.epochInfo();
        assertEq(price, 1e18);
        assertEq(id, 1);
        assertEq(endsAt, hook.epochEnd());
        assertEq(hook.totalValue(), 0);
        assertEq(shares.totalSupply(), 0);
    }

    // ---------------------------------------------------------------- frozen on the way out

    /// A curator asks to leave; its last epoch is scored; then, before settle() hands its slice back, the breaker
    /// freezes it. The slice still goes back to depositors and the bond still unlocks on time. One quirk is pinned here:
    /// the frozen flag stays set on the departed curator, and shows in curatorState, until it claims its bond. Only
    /// scoring clears the flag, and a curator with no slice is no longer scored.
    function test_curatorFrozenWhileLeaving_sliceReturned_bondUnlocks_flagStaysUntilClaim() public {
        _bootstrap();
        vm.prank(reckless);
        hook.exitCurator();
        uint64 leftIn = hook.epochId();
        vm.warp(hook.epochEnd());
        _swap(true, 1e12); // scores the epoch; settle() hasn't run yet
        assertTrue(hook.reallocPending());
        uint256 bond = hook.curatorAt(1).bond;

        vm.warp(vm.getBlockTimestamp() + 60);
        _swap(true, 80 ether); // a shock out of the leaving curator's range...
        _hold(6 minutes); // ...trips the breaker
        assertTrue(hook.curatorAt(1).frozen, "frozen while leaving");
        uint256 nav = hook.navAt(_spot());

        vm.prank(keeper);
        hook.settle();
        SuretyHook.Curator memory c = hook.curatorAt(1);
        assertFalse(c.active, "slice returned");
        assertEq(uint256(c.liquidity) + c.idle0 + c.idle1, 0, "nothing left in it");
        assertApproxEqAbs(hook.navAt(_spot()), nav, 1e4, "its capital went back to the vault");
        (,,, bool frozen) = hook.curatorState(reckless);
        assertTrue(frozen, "quirk: the flag stays");

        _settleHeld(); // not scored again (no slice), so the bond is untouched
        assertEq(hook.epochId(), leftIn + 2);
        assertEq(hook.curatorAt(1).bond, bond, "no slash after leaving");
        uint256 before = token1.balanceOf(reckless);
        vm.prank(reckless);
        hook.claimBond();
        assertEq(token1.balanceOf(reckless) - before, bond, "the bond unlocks on time");
        (,,, frozen) = hook.curatorState(reckless);
        assertFalse(frozen, "gone with the slot");
        _assertClaimsMatch();
    }
}
