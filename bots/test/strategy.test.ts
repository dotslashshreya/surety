import { describe, expect, it } from "vitest";

import {
  applyEvent,
  decideCareful,
  decideKeeper,
  decideReckless,
  emptyTracker,
  marketTrade,
  nextShockChunk,
  nextTarget,
  shockReached,
  type CuratorInput,
  type HookEvent,
  type Tracker,
} from "../src/strategy.ts";

const ME = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const rangeSet = (curator: string, tickLower = -3000, tickUpper = 3000): HookEvent => ({
  name: "RangeSet",
  curator,
  tickLower,
  tickUpper,
});
const fold = (events: HookEvent[]) => events.reduce((t, e) => applyEvent(t, ME, e), emptyTracker);

function input(tracker: Partial<Tracker>, rest: Partial<CuratorInput> = {}): CuratorInput {
  return {
    tracker: { ...emptyTracker, registered: true, range: { lower: -3000, upper: 3000 }, ...tracker },
    twapTick: 0,
    frozen: false,
    reallocPending: false,
    halfWidth: 3000,
    spacing: 60,
    maxRebalances: 3,
    ...rest,
  };
}

describe("applyEvent", () => {
  it("records registration and the latest range, ignoring other curators", () => {
    const t = fold([
      { name: "CuratorRegistered", curator: ME },
      rangeSet(ME, 60, 660),
      rangeSet(OTHER, -600, 600),
      { name: "CuratorFrozen", curator: OTHER },
    ]);
    expect(t).toMatchObject({ registered: true, range: { lower: 60, upper: 660 }, frozenSinceRange: false });
    expect(t.rangeSetsThisEpoch).toBe(1);
  });

  it("matches addresses whatever their capitalisation", () => {
    expect(fold([rangeSet(ME.toLowerCase())]).range).not.toBeNull();
  });

  it("counts range changes per epoch and resets the count when an epoch settles", () => {
    const t = fold([rangeSet(ME), rangeSet(ME), { name: "EpochSettled" }]);
    expect(t).toMatchObject({ rangeSetsThisEpoch: 0, settledSinceRange: true });
    expect(applyEvent(t, ME, rangeSet(ME))).toMatchObject({ rangeSetsThisEpoch: 1, settledSinceRange: false });
  });

  it("remembers a freeze until the next range change, across the settlement", () => {
    const t = fold([rangeSet(ME), { name: "CuratorFrozen", curator: ME }, { name: "EpochSettled" }]);
    expect(t.frozenSinceRange).toBe(true);
    expect(applyEvent(t, ME, rangeSet(ME)).frozenSinceRange).toBe(false);
  });

  it("forgets the old range when a curator registers again", () => {
    const t = fold([rangeSet(ME), { name: "CuratorRegistered", curator: ME }]);
    expect(t.range).toBeNull();
  });
});

describe("careful", () => {
  it("waits while frozen, and while settle() still has to move capital", () => {
    expect(decideCareful(input({ range: null }, { frozen: true })).action).toBe("wait");
    expect(decideCareful(input({ range: null }, { reallocPending: true })).action).toBe("wait");
  });

  it("re-centres only once the price drifts past 40% of the half-width", () => {
    expect(decideCareful(input({}, { twapTick: 1200 })).action).toBe("wait");
    expect(decideCareful(input({}, { twapTick: -1200 })).action).toBe("wait");
    expect(decideCareful(input({}, { twapTick: -1201 }))).toMatchObject({
      action: "setRange",
      range: { lower: -1260 - 3000, upper: -1260 + 3000 },
    });
  });

  it("sets a range if it has none, and re-arms after a freeze even with the price at the centre", () => {
    expect(decideCareful(input({ range: null })).action).toBe("setRange");
    expect(decideCareful(input({ frozenSinceRange: true })).action).toBe("setRange");
  });

  it("stops at the hook's limit of range changes per epoch", () => {
    expect(decideCareful(input({ rangeSetsThisEpoch: 2 }, { twapTick: 2000 })).action).toBe("setRange");
    const d = decideCareful(input({ rangeSetsThisEpoch: 3 }, { twapTick: 2000 }));
    expect(d).toMatchObject({ action: "wait", reason: expect.stringContaining("used") });
  });
});

describe("reckless", () => {
  const narrow = { halfWidth: 300 };

  it("never rebalances mid-epoch, however far the price goes", () => {
    expect(decideReckless(input({}, { ...narrow, twapTick: 50_000 })).action).toBe("wait");
  });

  it("picks one new narrow range after each settlement", () => {
    const d = decideReckless(input({ settledSinceRange: true }, { ...narrow, twapTick: 125 }));
    expect(d).toMatchObject({ action: "setRange", range: { lower: -180, upper: 420 } });
  });

  it("re-arms only after the frozen epoch is settled and the capital has moved", () => {
    const froze = { frozenSinceRange: true };
    expect(decideReckless(input(froze, { ...narrow, frozen: true })).action).toBe("wait");
    const scored = { ...froze, settledSinceRange: true };
    expect(decideReckless(input(scored, { ...narrow, reallocPending: true })).action).toBe("wait");
    expect(decideReckless(input(scored, narrow)).action).toBe("setRange");
  });
});

describe("keeper", () => {
  it("settles once the epoch has ended, or when an ended epoch still has capital to move", () => {
    expect(decideKeeper({ now: 99, epochEndsAt: 100, reallocPending: false }).action).toBe("wait");
    expect(decideKeeper({ now: 100, epochEndsAt: 100, reallocPending: false }).action).toBe("settle");
    expect(decideKeeper({ now: 1, epochEndsAt: 100, reallocPending: true }).action).toBe("settle");
  });
});

describe("market", () => {
  it("keeps every trade inside the size limits", () => {
    for (let i = 0; i < 2000; i++) {
      const t = marketTrade(1000 + Math.random() * 5000, 3000, 50, 500);
      expect(t.usd).toBeGreaterThanOrEqual(50);
      expect(t.usd).toBeLessThanOrEqual(500);
    }
  });

  it("leans back towards the target price but never trades one way only", () => {
    const buyShare = (price: number) => {
      let buys = 0;
      for (let i = 0; i < 1000; i++) if (marketTrade(price, 3000, 1, 2, () => i / 1000).buyMeth) buys++;
      return buys / 1000;
    };
    expect(buyShare(3000)).toBeCloseTo(0.5, 2);
    expect(buyShare(2940)).toBeCloseTo(0.7, 2); // 2% under: buy more
    expect(buyShare(3060)).toBeCloseTo(0.3, 2);
    expect(buyShare(1000)).toBeCloseTo(0.9, 2); // clamped
    expect(buyShare(9000)).toBeCloseTo(0.1, 2);
  });
});

describe("market target", () => {
  it("starts at the current price and holds through ordinary moves", () => {
    expect(nextTarget(3000, undefined, undefined)).toBe(3000);
    expect(nextTarget(2900, 2950, 3000)).toBe(3000);
    expect(nextTarget(3149, 3149, 3000)).toBe(3000);
  });

  it("adopts a price somebody else moved by more than 5%, so it never trades a shock away", () => {
    expect(nextTarget(2550, 3000, 3000)).toBe(2550);
    expect(nextTarget(3200, 3000, 3000)).toBe(3200);
  });

  it("does not follow its own trades: the last seen price is the one after them", () => {
    expect(nextTarget(3200, 3200, 3000)).toBe(3000);
  });

  it("adopts a price more than 10% from the target, even if it saw the move halfway", () => {
    expect(nextTarget(2550, 2620, 3000)).toBe(2550);
    expect(nextTarget(3400, 3350, 3000)).toBe(3400);
  });
});

describe("price shock", () => {
  it("stops within 0.3% of the target, in either direction", () => {
    expect(shockReached(2560, 2550, true)).toBe(false);
    expect(shockReached(2557, 2550, true)).toBe(true);
    expect(shockReached(2500, 2550, true)).toBe(true);
    expect(shockReached(3440, 3450, false)).toBe(true);
    expect(shockReached(3400, 3450, false)).toBe(false);
  });

  it("aims the next swap at the target", () => {
    expect(nextShockChunk(1000, 3000, 2900, 2800)).toBeCloseTo(1000);
    expect(nextShockChunk(1000, 3000, 2900, 2850)).toBeCloseTo(500);
  });

  it("never goes over the cap", () => {
    expect(nextShockChunk(1000, 3000, 2999, 2500, 1500)).toBe(1500);
    expect(nextShockChunk(1000, 3000, 3000, 2500, 1500)).toBe(1500);
    expect(nextShockChunk(1000, 3000, 2900, 2850, 1500)).toBeCloseTo(500);
  });

  it("never grows more than 2x or shrinks below a quarter", () => {
    expect(nextShockChunk(1000, 3000, 2999, 2500)).toBe(2000);
    expect(nextShockChunk(1000, 3000, 2600, 2599)).toBe(250);
    expect(nextShockChunk(1000, 3000, 3000, 2500)).toBe(2000);
    for (let i = 0; i < 2000; i++) {
      const next = nextShockChunk(1000, Math.random() * 4000, Math.random() * 4000, Math.random() * 4000);
      expect(next).toBeGreaterThanOrEqual(250);
      expect(next).toBeLessThanOrEqual(2000);
    }
  });
});
