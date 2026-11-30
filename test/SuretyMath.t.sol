// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

import {SuretyMath} from "../src/libraries/SuretyMath.sol";

/// @notice SuretyMath.liquidityFor, which sizes every slice and the anchor, against Uniswap's LiquidityAmounts.
contract SuretyMathTest is Test {
    int24 constant SPACING = 60;

    /// Uniswap's version, external so that its reverts can be caught.
    function uniswap(uint160 sqrtP, int24 tl, int24 tu, uint256 a0, uint256 a1) external pure returns (uint128) {
        return LiquidityAmounts.getLiquidityForAmounts(
            sqrtP, TickMath.getSqrtPriceAtTick(tl), TickMath.getSqrtPriceAtTick(tu), a0, a1
        );
    }

    /// For any price, range and amounts, liquidityFor never reverts, and gives exactly Uniswap's answer wherever
    /// Uniswap's doesn't revert (up to the 2^100 cap). The tokens that liquidity needs, rounded up as the PoolManager
    /// rounds them, are never more than 1 wei over what was offered: the 2 wei the hook holds back cover it. Half the
    /// runs put the price a hair inside one of the range's edges, where Uniswap's version overflows.
    function testFuzz_liquidityFor_matchesUniswap_andNeverReverts(
        uint256 priceSeed,
        int256 lowerSteps,
        uint256 widthSteps,
        uint256 a0,
        uint256 a1,
        bool hair
    ) public view {
        int24 lo = TickMath.minUsableTick(SPACING) / SPACING;
        int24 hi = TickMath.maxUsableTick(SPACING) / SPACING;
        int24 tl = int24(bound(lowerSteps, lo, hi - 1)) * SPACING;
        int24 tu = tl + int24(int256(bound(widthSteps, 1, uint256(int256(hi * SPACING - tl) / SPACING)))) * SPACING;
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(tl);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(tu);
        uint160 sqrtP = hair
            ? (priceSeed % 2 == 0 ? sqrtA + 1 + uint160(priceSeed % 8) : sqrtB - 1 - uint160(priceSeed % 8))
            : uint160(bound(priceSeed, TickMath.MIN_SQRT_PRICE, TickMath.MAX_SQRT_PRICE - 1));
        a0 = bound(a0, 0, 1e30);
        a1 = bound(a1, 0, 1e30);

        uint128 ours = SuretyMath.liquidityFor(sqrtP, tl, tu, a0, a1);
        try this.uniswap(sqrtP, tl, tu, a0, a1) returns (uint128 theirs) {
            assertEq(ours, theirs < 2 ** 100 ? theirs : 2 ** 100, "same answer where Uniswap's works");
        } catch {}

        if (ours == 0) return;
        uint256 need0;
        uint256 need1;
        if (sqrtP <= sqrtA) {
            need0 = SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, ours, true);
        } else if (sqrtP < sqrtB) {
            need0 = SqrtPriceMath.getAmount0Delta(sqrtP, sqrtB, ours, true);
            need1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtP, ours, true);
        } else {
            need1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, ours, true);
        }
        assertLe(need0, a0 + 1, "never needs more token0 than offered");
        assertLe(need1, a1 + 1, "never needs more token1 than offered");
    }

    /// The case settle() tripped over: the price one unit above a range's lower edge. Uniswap's version reverts; this
    /// one returns what token0 can fund, which then needs just 1 wei of token1.
    function test_liquidityFor_aHairAboveTheLowerEdge() public {
        uint160 sqrtP = TickMath.getSqrtPriceAtTick(-300) + 1;
        vm.expectRevert();
        this.uniswap(sqrtP, -300, 300, 45 ether, 45 ether);
        uint128 l = SuretyMath.liquidityFor(sqrtP, -300, 300, 45 ether, 45 ether);
        assertGt(l, 0);
        assertEq(SqrtPriceMath.getAmount1Delta(TickMath.getSqrtPriceAtTick(-300), sqrtP, l, true), 1);
        assertLe(SqrtPriceMath.getAmount0Delta(sqrtP, TickMath.getSqrtPriceAtTick(300), l, true), 45 ether + 1);
    }
}
