import { describe, expect, it } from "vitest";

import { priceSeries, spotAt, twap } from "./priceSeries";
import { easeOut, tween } from "./tween";

describe("the header price line", () => {
  const shock = [
    { t: 0, p: 3000 },
    { t: 600, p: 2550 },
  ];

  it("shows spot dropping at once and the 5-minute average catching up over 5 minutes", () => {
    const series = priceSeries(shock, 1200, 1200, 120);
    const at = (t: number) => series.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
    expect(at(540).spot).toBe(3000);
    expect(at(610).spot).toBe(2550);
    expect(at(750).avg).toBeCloseTo(2775, 0);
    expect(at(1000).avg).toBeCloseTo(2550, 0);
  });

  it("starts from the first price when the pool is younger than the span", () => {
    const series = priceSeries([{ t: 0, p: 3000 }], 60, 1800, 10);
    expect(series[0].t).toBe(0);
    expect(series[series.length - 1].t).toBe(60);
    expect(series.every((p) => p.spot === 3000 && Math.abs(p.avg - 3000) < 1e-9)).toBe(true);
  });

  it("copes with a chain clock behind the first price", () => {
    expect(priceSeries([{ t: 100, p: 5 }], 90, 1800, 2).every((p) => p.spot === 5)).toBe(true);
  });

  it("reads the last price set at or before a time, and weights the average by time", () => {
    const h = [
      { t: 0, p: 10 },
      { t: 5, p: 20 },
    ];
    expect(spotAt(h, 4.9)).toBe(10);
    expect(spotAt(h, 5)).toBe(20);
    expect(twap(h, 10, 10)).toBe(15);
    expect(twap([], 10, 10)).toBe(0);
  });
});

describe("the bond count-down", () => {
  it("starts at the old value, ends exactly at the new one, and only moves one way", () => {
    expect(tween(9000, 4940, 0, 900)).toBe(9000);
    expect(tween(9000, 4940, 900, 900)).toBe(4940);
    expect(tween(9000, 4940, 5000, 900)).toBe(4940);
    let prev = 9000;
    for (let ms = 0; ms <= 900; ms += 30) {
      const v = tween(9000, 4940, ms, 900);
      expect(v).toBeLessThanOrEqual(prev);
      prev = v;
    }
  });

  it("does most of its movement early, like a strong ease-out", () => {
    expect(easeOut(0)).toBe(0);
    expect(easeOut(1)).toBe(1);
    expect(easeOut(0.3)).toBeGreaterThan(0.8);
  });
});
