import { describe, expect, it } from "vitest";

import type { Deployment } from "../chain/config";
import type { HookEvent, History } from "../chain/events";
import type { CuratorSnapshot, Snapshot } from "../chain/reader";
import { behindOf, buildView, feedOf, statusOf } from "./view";

const E18 = 10n ** 18n;
const CAREFUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const RECKLESS = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

// Only the fields the view reads.
const deployment = (methIsToken0: boolean) =>
  ({ careful: CAREFUL, reckless: RECKLESS, methIsToken0 }) as unknown as Deployment;
const D = deployment(true); // token1 is mUSDC, so token1 amounts are dollars

function curator(over: Partial<CuratorSnapshot> = {}): CuratorSnapshot {
  return {
    slot: 0,
    owner: CAREFUL,
    active: true,
    exiting: false,
    frozen: false,
    needsRearm: false,
    tickLower: 77_040,
    tickUpper: 83_040,
    liquidity: 1n,
    bond: 18_000n * E18,
    idle0: 0n,
    idle1: 0n,
    v0: 90_000n * E18,
    lastExcess: 0n,
    fg0Freeze: 0n,
    fg1Freeze: 0n,
    value: 90_000n * E18,
    bench: 90_000n * E18,
    ...over,
  };
}

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    blockNumber: 1n,
    blockTime: 1_000,
    poolId: "0x00",
    epochId: 3,
    epochEnd: 2_800,
    reallocPending: false,
    openBatch: 2n,
    markSqrtPrice: BigInt(Math.round(Math.sqrt(3000) * 2 ** 48)) << 48n,
    spotTick: 80_067,
    twapTick: 80_067,
    anchorValue: 20_000n * E18,
    reserveValue: 0n,
    shareSupply: 190_000n * E18,
    curators: [curator(), curator({ slot: 1, owner: RECKLESS, value: 90_000n * E18, bond: 4_600n * E18 })],
    ...over,
  };
}

const event = (name: string, args: HookEvent["args"], time = 500, key = name + JSON.stringify(args, String)) => ({
  name,
  args,
  time,
  key,
});
const history = (events: HookEvent[] = [], complete = true): History => ({
  events,
  ticks: [{ t: 0, tick: 80_067 }],
  complete,
});

describe("how far behind", () => {
  it("is nothing without a slice, never negative, and matches the breaker's 5% line", () => {
    expect(behindOf(curator({ active: false }))).toBeNull();
    expect(behindOf(curator({ bench: 0n }))).toBeNull();
    expect(behindOf(curator({ value: 91_000n * E18 }))).toBe(0);
    expect(behindOf(curator({ value: 85_500n * E18 }))).toBeCloseTo(0.05, 6);
    expect(behindOf(curator({ value: 81_000n * E18 }))).toBeCloseTo(0.1, 6);
  });
});

describe("status", () => {
  it("follows the contract's flags", () => {
    expect(statusOf(curator()).status).toBe("live");
    expect(statusOf(curator({ exiting: true })).text).toContain("leaving");
    expect(statusOf(curator({ frozen: true })).status).toBe("frozen");
    expect(statusOf(curator({ active: false, needsRearm: true })).text).toBe("Waiting for a new range");
    expect(statusOf(curator({ active: false })).text).toBe("Joins at the next settlement");
    expect(statusOf(curator({ active: false, tickLower: 0, tickUpper: 0 })).text).toBe("Waiting for a range");
  });
});

describe("the event log", () => {
  const events = [
    event("EpochSettled", { epochId: 2n }, 100),
    event("CuratorFrozen", { epochId: 3n, curator: RECKLESS }, 200),
    event("CuratorSlashed", { epochId: 3n, curator: RECKLESS, amount: 4_000n * E18 }, 300),
    event("Reallocated", { epochId: 3n, from: RECKLESS, to: CAREFUL, value: 12_000n * E18 }, 301),
    event("PerformanceFeePaid", { epochId: 3n, curator: CAREFUL, value: 102n * E18, shares: 1n }, 302),
    event("SettleRewardPaid", { caller: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", amount: 200n * E18 }, 303),
    event("RangeSet", { curator: CAREFUL }, 304),
  ];

  it("tells each event in plain words, newest first, and leaves out the ones it doesn't show", () => {
    const feed = feedOf(history(events), D, 3000);
    expect(feed.map((f) => f.tone)).toEqual(["info", "gain", "info", "slash", "freeze", "info"]);
    expect(feed[3].text).toBe("Reckless slashed $4,000 from its bond, to repay depositors.");
    expect(feed[4].text).toContain("Reckless frozen");
    expect(feed[2].text).toBe("$12,000 of capital moved from Reckless to Careful.");
    expect(feed[0].text).toContain("0x90F7…b906 earned $200");
  });

  it("leaves out rounding dust, such as the few wei slashed in an epoch with no trading", () => {
    const dust = [
      event("EpochSettled", { epochId: 2n, nav: 1n }, 100),
      event("CuratorSlashed", { epochId: 2n, curator: CAREFUL, amount: 7n }, 101),
      event("SettleRewardPaid", { caller: CAREFUL, amount: 3n }, 102),
    ];
    expect(feedOf(history(dust), D, 3000).map((f) => f.text)).toEqual(["Epoch 2 ended and was scored."]);
    expect(buildView(snapshot(), history(dust), D, 1_000).curators[0].lastSlash).toBe(0);
  });

  it("values amounts at the price of their own moment when token1 is mETH", () => {
    const d = deployment(false);
    const h: History = {
      events: [event("CuratorSlashed", { epochId: 1n, curator: RECKLESS, amount: E18 }, 50)],
      ticks: [
        { t: 0, tick: -80_067 },
        { t: 100, tick: -78_440 }, // later, cheaper
      ],
      complete: true,
    };
    expect(feedOf(h, d, 1)[0].text).toContain("$3,000");
  });
});

describe("the dashboard view", () => {
  it("shows each curator's share, bond against what it registered, and last epoch's slash", () => {
    const h = history([
      event("CuratorRegistered", { curator: RECKLESS, bond: 9_000n * E18 }),
      event("CuratorSlashed", { epochId: 2n, curator: RECKLESS, amount: 4_400n * E18 }),
      event("CuratorSlashed", { epochId: 1n, curator: CAREFUL, amount: 5n * E18 }),
    ]);
    const v = buildView(snapshot(), h, D, 1_000);
    const [careful, reckless] = v.curators;
    expect(careful.name).toBe("Careful");
    expect(careful.share).toBeCloseTo(0.45, 3);
    expect(careful.lastSlash).toBe(0); // an older epoch's slash is not "last epoch"
    expect(reckless.bond).toBe(4_600);
    expect(reckless.bondStart).toBe(9_000);
    expect(reckless.lastSlashUsd).toBeCloseTo(4_400, 6);
    expect(v.anchorShare).toBeCloseTo(0.1, 3);
    // 90,000 + 90,000 + the 20,000 anchor: the same holdings the cards add up to.
    expect(v.vaultUsd).toBeCloseTo(200_000, 0);
    expect(v.sharePriceUsd).toBeCloseTo(200_000 / 190_000, 5); // token1 is mUSDC here
    expect(v.price).toBeCloseTo(3000, -1);
    expect(v.ended).toBe(false);
    expect(buildView(snapshot(), h, D, 2_800).ended).toBe(true);
  });

  it("doesn't guess a bond's start while older events are still being read", () => {
    const registered = event("CuratorRegistered", { curator: RECKLESS, bond: 9_000n * E18 });
    const reading = buildView(snapshot(), history([registered], false), D, 1_000);
    expect(reading.historyComplete).toBe(false);
    expect(reading.curators[0].bondStart).toBeNull(); // careful's registration isn't among the events read so far
    expect(reading.curators[1].bondStart).toBe(9_000);
    const read = buildView(snapshot(), history([registered]), D, 1_000);
    expect(read.historyComplete).toBe(true);
    expect(read.curators[0].bondStart).toBe(18_000); // no registration in the whole history: the bond as it stands
  });

  it("orders the range in dollars whichever way round the tokens are", () => {
    const d = deployment(false);
    const s = snapshot({ curators: [curator({ tickLower: -83_040, tickUpper: -77_040 })], twapTick: -80_067 });
    const range = buildView(s, history(), d, 1_000).curators[0].range!;
    expect(range.lo).toBeLessThan(range.hi);
    expect(range.lo).toBeGreaterThan(2_000);
    expect(range.hi).toBeLessThan(4_200);
  });
});
