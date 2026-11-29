// What each bot decides, as pure functions: no chain calls here, so every branch is unit-tested.
import { centredRange, type Range } from "./math.ts";

// ---------------------------------------------------------------- a curator's history, rebuilt from events

export type HookEvent =
  | { name: "CuratorRegistered"; curator: string }
  | { name: "RangeSet"; curator: string; tickLower: number; tickUpper: number }
  | { name: "CuratorFrozen"; curator: string }
  | { name: "EpochSettled" };

export interface Tracker {
  registered: boolean;
  range: Range | null;
  /** setRange calls in the current epoch; the hook allows `maxRebalances`. */
  rangeSetsThisEpoch: number;
  /** An epoch has been settled since the range was last set. */
  settledSinceRange: boolean;
  /** The breaker froze this curator since the range was last set. */
  frozenSinceRange: boolean;
}

export const emptyTracker: Tracker = {
  registered: false,
  range: null,
  rangeSetsThisEpoch: 0,
  settledSinceRange: false,
  frozenSinceRange: false,
};

/** Fold one hook event into what we know about curator `me`. The hook has no view that returns a range. */
export function applyEvent(t: Tracker, me: string, e: HookEvent): Tracker {
  if (e.name === "EpochSettled") return { ...t, rangeSetsThisEpoch: 0, settledSinceRange: true };
  if (e.curator.toLowerCase() !== me.toLowerCase()) return t;
  switch (e.name) {
    case "CuratorRegistered":
      return { ...emptyTracker, registered: true };
    case "RangeSet":
      return {
        ...t,
        range: { lower: e.tickLower, upper: e.tickUpper },
        rangeSetsThisEpoch: t.rangeSetsThisEpoch + 1,
        settledSinceRange: false,
        frozenSinceRange: false,
      };
    case "CuratorFrozen":
      return { ...t, frozenSinceRange: true };
  }
}

// ---------------------------------------------------------------- curators

export interface CuratorInput {
  tracker: Tracker;
  /** 5-minute TWAP tick: what the hook's guardrail measures a new range against. Never spot. */
  twapTick: number;
  frozen: boolean;
  /** The epoch is scored but settle() has not moved the capital yet. */
  reallocPending: boolean;
  halfWidth: number;
  spacing: number;
  maxRebalances: number;
}

export type Decision = { action: "setRange"; range: Range; reason: string } | { action: "wait"; reason: string };

function blocked(i: CuratorInput): Decision | null {
  if (i.frozen) return { action: "wait", reason: "frozen until the epoch is settled" };
  if (i.reallocPending) return { action: "wait", reason: "waiting for settle() to move capital" };
  return null;
}

function setRange(i: CuratorInput, reason: string): Decision {
  if (i.tracker.rangeSetsThisEpoch >= i.maxRebalances) {
    return { action: "wait", reason: `all ${i.maxRebalances} range changes for this epoch are used` };
  }
  return { action: "setRange", range: centredRange(i.twapTick, i.halfWidth, i.spacing), reason };
}

/** Careful: a wide range, re-centred once the price drifts past `driftFraction` of the half-width. */
export function decideCareful(i: CuratorInput, driftFraction = 0.4): Decision {
  const stop = blocked(i);
  if (stop) return stop;
  const { range, frozenSinceRange } = i.tracker;
  if (!range) return setRange(i, "first range");
  if (frozenSinceRange) return setRange(i, "re-arming after a freeze");
  const drift = Math.abs(i.twapTick - (range.lower + range.upper) / 2);
  const limit = driftFraction * ((range.upper - range.lower) / 2);
  if (drift > limit) return setRange(i, `price drifted ${Math.round(drift)} ticks from the centre`);
  return { action: "wait", reason: "price is still near the centre of the range" };
}

/**
 * Reckless: the narrowest range allowed, never rebalanced mid-epoch. Deliberately bad and predictable. It picks a
 * new range once after each settlement, which also re-arms it after a freeze.
 */
export function decideReckless(i: CuratorInput): Decision {
  const stop = blocked(i);
  if (stop) return stop;
  if (!i.tracker.range) return setRange(i, "first range");
  if (i.tracker.settledSinceRange) return setRange(i, "new epoch");
  return { action: "wait", reason: "never rebalances mid-epoch" };
}

// ---------------------------------------------------------------- keeper

export interface KeeperInput {
  now: number;
  epochEndsAt: number;
  reallocPending: boolean;
}

export function decideKeeper(i: KeeperInput): { action: "settle" | "wait"; reason: string } {
  if (i.reallocPending) return { action: "settle", reason: "an ended epoch is waiting to move capital" };
  if (i.now >= i.epochEndsAt) return { action: "settle", reason: "the epoch has ended" };
  return { action: "wait", reason: `epoch ends in ${i.epochEndsAt - i.now} s` };
}

// ---------------------------------------------------------------- market

export interface Trade {
  buyMeth: boolean;
  usd: number;
}

/**
 * One random trade. It leans towards `targetPrice`, so volume doesn't walk the price far away over a long run.
 * `random` returns numbers in [0, 1).
 */
export function marketTrade(
  price: number,
  targetPrice: number,
  minUsd: number,
  maxUsd: number,
  random: () => number = Math.random,
): Trade {
  const lean = ((targetPrice - price) / targetPrice) * 10;
  const pBuy = Math.min(0.9, Math.max(0.1, 0.5 + lean));
  const buyMeth = random() < pBuy;
  return { buyMeth, usd: Math.round(minUsd + random() * (maxUsd - minUsd)) };
}

/**
 * Where the market bot leans next. A move somebody else made, of more than 5% since the bot last looked or more than
 * 10% from its target, is a repricing: it adopts the new price instead of trading it away (which would also undo the
 * demo's price shock). Its own trades never move the target, or it would follow its own random walk.
 */
export function nextTarget(price: number, lastSeen: number | undefined, target: number | undefined): number {
  if (target === undefined) return price;
  const jumped = lastSeen !== undefined && Math.abs(price / lastSeen - 1) > 0.05;
  return jumped || Math.abs(price / target - 1) > 0.1 ? price : target;
}

/** Whether a scripted price move has reached its target (within 0.3%). */
export function shockReached(price: number, target: number, falling: boolean): boolean {
  return falling ? price <= target * 1.003 : price >= target * 0.997;
}

/**
 * Size of the next swap in a scripted price move, from how far the last one moved the price. Liquidity thins out
 * where a narrow range ends, so each step is kept between a quarter and double of the previous one, and under
 * `cap`: one oversized swap would carry the price well past the target.
 */
export function nextShockChunk(
  lastUsd: number,
  priceBefore: number,
  priceNow: number,
  target: number,
  cap = Infinity,
): number {
  const moved = priceNow - priceBefore;
  if (moved === 0) return Math.min(cap, lastUsd * 2);
  const ideal = lastUsd * ((target - priceNow) / moved);
  return Math.min(cap, lastUsd * 2, Math.max(lastUsd * 0.25, ideal));
}
