// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ScoreLib} from "./ScoreLib.sol";

/// @title SuretyMath
/// @notice Deployed (linked) library holding the hook's heavy math: tick conversion, position valuation, liquidity
///         sizing, the benchmark and the guard on the benchmark's fee growth.
/// @dev Public functions are called with DELEGATECALL, so their bytecode lives here and not in SuretyHook. This keeps
///      the hook under the 24,576-byte deploy limit (EIP-170). Each call costs a little gas: about 2.6k for the first
///      (cold) call in a transaction, then about 100 plus ABI encoding.
library SuretyMath {
    /// @notice Keeps a thin pool from inflating the benchmark's fee term.
    /// @dev Fee growth is per unit of liquidity in range. When the curators' ranges are out of the price, only the
    ///      small full-range anchor is in range, so one swap fee raises the growth a lot, and a benchmark, which is
    ///      priced per unit of growth, would be credited several times that fee. The guard caps each swap's growth at
    ///      what the same fee would cause if the pool were as deep as the whole vault spread across all prices.
    struct BenchGuard {
        uint256 depthFloor; // the vault's liquidity if it were all full range; set at each reallocation
        uint256 thin0; // fee growth the benchmark leaves out
        uint256 thin1;
    }

    /// @dev Transient slot for the input token's fee growth before a swap. Libraries run in the hook's context.
    bytes32 private constant GROWTH_SLOT = keccak256("surety.growthBeforeSwap");

    uint256 private constant Q96 = 1 << 96;
    /// @dev 2^100: under the PoolManager's per-tick limit (2^128 / the number of ticks) with four positions on one
    ///      tick, for any tick spacing.
    uint256 private constant MAX_LIQUIDITY = 1 << 100;

    /// @dev The input token's fee growth: the only one a swap changes. Same slot layout as StateLibrary.
    function _inputGrowth(IPoolManager manager, PoolId poolId, bool zeroForOne) private view returns (uint256) {
        bytes32 state = keccak256(abi.encodePacked(PoolId.unwrap(poolId), StateLibrary.POOLS_SLOT));
        uint256 offset = StateLibrary.FEE_GROWTH_GLOBAL0_OFFSET + (zeroForOne ? 0 : 1);
        return uint256(manager.extsload(bytes32(uint256(state) + offset)));
    }

    function noteFeeGrowth(IPoolManager manager, PoolId poolId, bool zeroForOne) public {
        uint256 g = _inputGrowth(manager, poolId, zeroForOne);
        bytes32 slot = GROWTH_SLOT;
        assembly {
            tstore(slot, g)
        }
    }

    /// @notice After a swap: whatever its fee growth exceeds the growth the same fee would cause with `depthFloor`
    ///         liquidity in range is left out of the benchmark. So no benchmark earns more than its capital share of
    ///         any swap's fee, however thin the pool was, and even if the swap crossed from deep liquidity into thin.
    ///         In a deep pool nothing is left out and nothing is written.
    /// @dev The cap rounds up, so the benchmark is never cut by rounding (rounding favours depositors).
    function capFeeGrowth(
        BenchGuard storage guard,
        IPoolManager manager,
        PoolId poolId,
        bool zeroForOne,
        BalanceDelta delta,
        uint24 fee
    ) public {
        uint256 depth = guard.depthFloor;
        if (depth == 0) return;
        uint256 current = _inputGrowth(manager, poolId, zeroForOne);
        uint256 before;
        bytes32 slot = GROWTH_SLOT;
        assembly {
            before := tload(slot)
        }
        uint256 grown;
        unchecked {
            grown = current - before;
        }
        int128 paid = zeroForOne ? delta.amount0() : delta.amount1(); // negative: the swapper's input
        uint256 feePaid = (uint256(uint128(-paid)) * fee + 1e6 - 1) / 1e6;
        uint256 cap = FullMath.mulDivRoundingUp(feePaid, 1 << 128, depth);
        if (grown <= cap) return;
        if (zeroForOne) guard.thin0 += grown - cap;
        else guard.thin1 += grown - cap;
    }

    /// @notice The pool's fee growth as the benchmark counts it.
    function benchGrowth(BenchGuard storage guard, IPoolManager manager, PoolId poolId)
        public
        view
        returns (uint256 g0, uint256 g1)
    {
        (g0, g1) = StateLibrary.getFeeGrowthGlobals(manager, poolId);
        unchecked {
            g0 -= guard.thin0;
            g1 -= guard.thin1;
        }
    }

    function setDepthFloor(BenchGuard storage guard, uint256 navValue, uint160 sqrtP) public {
        guard.depthFloor = FullMath.mulDiv(navValue, 1 << 96, 2 * uint256(sqrtP));
    }

    function sqrtAtTick(int24 tick) public pure returns (uint160) {
        return TickMath.getSqrtPriceAtTick(tick);
    }

    function tickAtSqrt(uint160 sqrtP) public pure returns (int24) {
        return TickMath.getTickAtSqrtPrice(sqrtP);
    }

    /// @notice Value in token1 at `sqrtP` of `liquidity` in [tickLower, tickUpper], plus loose tokens (extra0, extra1).
    function positionValue(
        uint160 sqrtP,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint256 extra0,
        uint256 extra1
    ) public pure returns (uint256) {
        (uint256 p0, uint256 p1) = ScoreLib.amountsForLiquidity(
            sqrtP, TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), liquidity
        );
        return ScoreLib.value(p0 + extra0, p1 + extra1, sqrtP);
    }

    /// @notice Value at `sqrtP` of `owner`'s live position (tickLower, tickUpper, salt) in the pool, including its
    ///         uncollected fees, plus loose tokens. Reads the PoolManager's storage directly.
    function livePositionValue(
        IPoolManager manager,
        PoolId poolId,
        address owner,
        int24 tickLower,
        int24 tickUpper,
        bytes32 salt,
        uint256 extra0,
        uint256 extra1,
        uint160 sqrtP
    ) public view returns (uint256) {
        (uint128 liq, uint256 last0, uint256 last1) =
            StateLibrary.getPositionInfo(manager, poolId, owner, tickLower, tickUpper, salt);
        (uint256 in0, uint256 in1) = StateLibrary.getFeeGrowthInside(manager, poolId, tickLower, tickUpper);
        return positionValue(
            sqrtP,
            tickLower,
            tickUpper,
            liq,
            extra0 + ScoreLib.feesOwed(liq, in0, last0),
            extra1 + ScoreLib.feesOwed(liq, in1, last1)
        );
    }

    /// @notice Largest liquidity in [tickLower, tickUpper] that (amount0, amount1) can fund at `sqrtP`. Never reverts.
    /// @dev Uniswap's LiquidityAmounts works out the liquidity each token could fund and reverts if either figure doesn't
    ///      fit in 128 bits, even though only the smaller one is used. With the price a hair inside a range's edge, or
    ///      near either end of the tick range, the unused figure overflows, and settle() would revert with it. Here each
    ///      figure saturates instead, and the result is capped at MAX_LIQUIDITY. Otherwise the answer is Uniswap's.
    ///      What a slice can't deploy stays idle, as leftovers already do.
    function liquidityFor(uint160 sqrtP, int24 tickLower, int24 tickUpper, uint256 amount0, uint256 amount1)
        public
        pure
        returns (uint128)
    {
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(tickUpper);
        uint256 liquidity;
        if (sqrtP <= sqrtA) {
            liquidity = _forAmount0(sqrtA, sqrtB, amount0);
        } else if (sqrtP < sqrtB) {
            uint256 l0 = _forAmount0(sqrtP, sqrtB, amount0);
            uint256 l1 = _forAmount1(sqrtA, sqrtP, amount1);
            liquidity = l0 < l1 ? l0 : l1;
        } else {
            liquidity = _forAmount1(sqrtA, sqrtB, amount1);
        }
        return uint128(liquidity < MAX_LIQUIDITY ? liquidity : MAX_LIQUIDITY);
    }

    /// @dev Liquidity `amount0` funds between sqrtA and sqrtB, as LiquidityAmounts.getLiquidityForAmount0.
    function _forAmount0(uint160 sqrtA, uint160 sqrtB, uint256 amount0) private pure returns (uint256) {
        return _mulDivOrMax(amount0, FullMath.mulDiv(sqrtA, sqrtB, Q96), sqrtB - sqrtA);
    }

    /// @dev Liquidity `amount1` funds between sqrtA and sqrtB, as LiquidityAmounts.getLiquidityForAmount1.
    function _forAmount1(uint160 sqrtA, uint160 sqrtB, uint256 amount1) private pure returns (uint256) {
        return _mulDivOrMax(amount1, Q96, sqrtB - sqrtA);
    }

    /// @dev a * b / d rounded down, or type(uint256).max where FullMath.mulDiv would overflow and revert.
    function _mulDivOrMax(uint256 a, uint256 b, uint256 d) private pure returns (uint256) {
        uint256 hi; // the high 256 bits of a * b; FullMath.mulDiv needs hi < d
        assembly ("memory-safe") {
            let mm := mulmod(a, b, not(0))
            let lo := mul(a, b)
            hi := sub(sub(mm, lo), lt(mm, lo))
        }
        return hi < d ? FullMath.mulDiv(a, b, d) : type(uint256).max;
    }

    /// @notice See ScoreLib.benchmark.
    function benchmark(uint256 v0, uint160 sqrtP0, uint160 sqrtP1, uint256 dg0, uint256 dg1)
        public
        pure
        returns (uint256)
    {
        return ScoreLib.benchmark(v0, sqrtP0, sqrtP1, dg0, dg1);
    }
}
