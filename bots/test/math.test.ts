import { describe, expect, it } from "vitest";

import { centredRange, minAmountOut, priceAtTick, token1ToUsd, usdToWei } from "../src/math.ts";

const E18 = 10n ** 18n;

describe("priceAtTick", () => {
  it("is mUSDC per mETH whichever way round the tokens are", () => {
    expect(priceAtTick(80067, true)).toBeCloseTo(3000, -1);
    expect(priceAtTick(-80067, false)).toBeCloseTo(3000, -1);
  });
});

describe("centredRange", () => {
  it("rounds the centre down to the spacing, including below zero", () => {
    expect(centredRange(125, 300, 60)).toEqual({ lower: -180, upper: 420 });
    expect(centredRange(-125, 300, 60)).toEqual({ lower: -480, upper: 120 });
    expect(centredRange(-120, 300, 60)).toEqual({ lower: -420, upper: 180 });
  });

  it("always gives usable ticks with the price inside", () => {
    for (let i = 0; i < 5000; i++) {
      const tick = Math.floor(Math.random() * 400_000) - 200_000;
      const halfWidth = 60 * (5 + Math.floor(Math.random() * 100));
      const r = centredRange(tick, halfWidth, 60);
      expect(Math.abs(r.lower % 60)).toBe(0);
      expect(Math.abs(r.upper % 60)).toBe(0);
      expect(r.lower).toBeLessThan(tick);
      expect(r.upper).toBeGreaterThan(tick);
    }
  });
});

describe("amounts", () => {
  it("converts dollars to token wei", () => {
    expect(usdToWei(3000, true, 3000)).toBe(E18);
    expect(usdToWei(3000, false, 3000)).toBe(3000n * E18);
  });

  it("sets a minimum output from the spot price and a tolerance", () => {
    // Buying mETH with 3,000 mUSDC at 3,000: about 1 mETH, less 5%.
    const bought = minAmountOut(3000n * E18, true, 3000, 0.05);
    expect(bought).toBeGreaterThan((949n * E18) / 1000n);
    expect(bought).toBeLessThanOrEqual((95n * E18) / 100n);
    // Selling 1 mETH: about 3,000 mUSDC, less 5%.
    expect(minAmountOut(E18, false, 3000, 0.05)).toBe(2850n * E18);
  });

  it("reads token1 amounts as dollars", () => {
    expect(token1ToUsd(500n * E18, true, 3000)).toBe(500); // token1 is mUSDC
    expect(token1ToUsd(2n * E18, false, 3000)).toBe(6000); // token1 is mETH
  });
});
