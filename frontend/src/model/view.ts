// From a chain snapshot and the hook's events to what the screen shows. Pure, so every rule is unit-tested.
import { priceAtTick, token1ToUsd } from "../../../bots/src/math.ts";
import type { Deployment } from "../chain/config";
import type { HookEvent, History } from "../chain/events";
import type { Snapshot, CuratorSnapshot } from "../chain/reader";
import { usd } from "./format";
import { priceSeries, type PricePoint } from "./priceSeries";

export const BREAKER = 0.05; // breakerBps in DeploySurety.s.sol

export type CuratorStatus = "live" | "frozen" | "rearm";
export type Tone = "freeze" | "slash" | "gain" | "info";

export interface CuratorView {
  key: string;
  name: string;
  strategy: string;
  status: CuratorStatus;
  statusText: string;
  /** How far behind its benchmark, as the breaker measures it; null while it holds no slice. */
  behind: number | null;
  valueUsd: number;
  share: number;
  /** The bond in its own token (token1), and what one unit is worth in dollars now. */
  bond: number;
  /** The bond it registered with; null until the events that say so have been read. */
  bondStart: number | null;
  bondSymbol: string;
  unitUsd: number;
  lastSlash: number; // bond units
  lastSlashUsd: number;
  lastFeeUsd: number;
  range: { lo: number; hi: number } | null;
}

export interface FeedItem {
  key: string;
  time: number; // chain seconds
  tone: Tone;
  text: string;
}

export interface PoolView {
  price: number;
  average: number;
  series: PricePoint[];
  epochId: number;
  epochEnd: number;
  ended: boolean;
  reallocPending: boolean;
  sharePriceUsd: number;
  /** One unit of token1, in which bonds and the hook's figures are counted, in dollars. */
  token1Usd: number;
  vaultUsd: number;
  anchorUsd: number;
  anchorShare: number;
  curators: CuratorView[];
  feed: FeedItem[];
  /** False while older events are still being read. */
  historyComplete: boolean;
}

const toNumber = (x: bigint) => Number(x / 10n ** 12n) / 1e6;

export function nameOf(address: string, d: Deployment): string {
  const a = address.toLowerCase();
  if (a === d.careful.toLowerCase()) return "Careful";
  if (a === d.reckless.toLowerCase()) return "Reckless";
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function strategyOf(address: string, d: Deployment): string {
  const a = address.toLowerCase();
  if (a === d.careful.toLowerCase()) return "Wide range, recentred when the price drifts";
  if (a === d.reckless.toLowerCase()) return "Narrow range around the price, never rebalanced";
  return "Independent curator";
}

export function statusOf(c: CuratorSnapshot): { status: CuratorStatus; text: string } {
  if (c.frozen) return { status: "frozen", text: "Frozen until the epoch ends" };
  if (c.needsRearm) return { status: "rearm", text: "Waiting for a new range" };
  if (!c.active) {
    return { status: "rearm", text: c.tickUpper > c.tickLower ? "Joins at the next settlement" : "Waiting for a range" };
  }
  return { status: "live", text: c.exiting ? "Live, leaving at the next settlement" : "Live" };
}

export function behindOf(c: CuratorSnapshot): number | null {
  if (!c.active || c.bench === 0n) return null;
  if (c.value >= c.bench) return 0;
  return Number(((c.bench - c.value) * 1_000_000n) / c.bench) / 1e6;
}

/** Spot price, in mUSDC per mETH, at the last swap at or before `t`. */
function priceAt(history: History, t: number, d: Deployment, fallback: number): number {
  let tick: number | null = null;
  for (const h of history.ticks) {
    if (h.t > t) break;
    tick = h.tick;
  }
  return tick === null ? fallback : priceAtTick(tick, d.methIsToken0);
}

/** Under half a cent: rounding dust the hook still records (a few wei counted against a curator), not news. */
const DUST_USD = 0.005;

export function feedOf(history: History, d: Deployment, fallbackPrice: number): FeedItem[] {
  const items: FeedItem[] = [];
  for (const e of history.events) {
    const worth = (x: unknown) => token1ToUsd(x as bigint, d.methIsToken0, priceAt(history, e.time, d, fallbackPrice));
    const dollars = (x: unknown) => usd(worth(x));
    const money = e.args.amount ?? e.args.value;
    if (money !== undefined && worth(money) < DUST_USD) continue;
    const who = (x: unknown) => nameOf(x as string, d);
    const add = (tone: Tone, text: string) => items.push({ key: e.key, time: e.time, tone, text });
    switch (e.name) {
      case "EpochSettled":
        add("info", `Epoch ${e.args.epochId} ended and was scored.`);
        break;
      case "CuratorFrozen":
        add("freeze", `${who(e.args.curator)} frozen: its liquidity is out of the pool until the epoch ends.`);
        break;
      case "CuratorSlashed":
        add("slash", `${who(e.args.curator)} slashed ${dollars(e.args.amount)} from its bond, to repay depositors.`);
        break;
      case "PerformanceFeePaid":
        add("gain", `${who(e.args.curator)} beat its benchmark and earned a ${dollars(e.args.value)} fee.`);
        break;
      case "Reallocated":
        add("info", `${dollars(e.args.value)} of capital moved from ${who(e.args.from)} to ${who(e.args.to)}.`);
        break;
      case "SettleRewardPaid":
        add("info", `${who(e.args.caller)} earned ${dollars(e.args.amount)} for settling.`);
        break;
    }
  }
  return items.reverse().slice(0, 30);
}

/** The amount `name` recorded for `curator` in epoch `epochId`, or 0. */
function recorded(events: HookEvent[], name: string, field: string, curator: string, epochId: number): bigint {
  const hit = events.find(
    (e) =>
      e.name === name &&
      Number(e.args.epochId) === epochId &&
      String(e.args.curator).toLowerCase() === curator.toLowerCase(),
  );
  return hit ? (hit.args[field] as bigint) : 0n;
}

/** The bond the curator registered with (the latest registration). */
function registeredBond(events: HookEvent[], curator: string): bigint {
  let bond = 0n;
  for (const e of events) {
    if (e.name === "CuratorRegistered" && String(e.args.curator).toLowerCase() === curator.toLowerCase()) {
      bond = e.args.bond as bigint;
    }
  }
  return bond;
}

export function buildView(s: Snapshot, history: History, d: Deployment, now: number): PoolView {
  const average = priceAtTick(s.twapTick, d.methIsToken0);
  const price = priceAtTick(s.spotTick, d.methIsToken0);
  const token1Symbol = d.methIsToken0 ? "mUSDC" : "mETH";
  const unitUsd = d.methIsToken0 ? 1 : average;
  const inUsd = (x: bigint) => token1ToUsd(x, d.methIsToken0, average);
  // Depositor value now, at the 5-minute average: what the cards add up to, and what a deposit is priced at when
  // settle() processes it. (The hook's totalValue() quotes the same holdings at the epoch's starting price.)
  const total = s.curators.reduce((sum, c) => sum + c.value, s.anchorValue + s.reserveValue);
  const shareOf = (x: bigint) => (total > 0n ? Number((x * 10_000n) / total) / 10_000 : 0);
  const lastEpoch = s.epochId - 1;

  const curators = s.curators.map((c): CuratorView => {
    const { status, text } = statusOf(c);
    const real = (x: bigint) => (inUsd(x) < DUST_USD ? 0n : x);
    const slash = real(recorded(history.events, "CuratorSlashed", "amount", c.owner, lastEpoch));
    const fee = real(recorded(history.events, "PerformanceFeePaid", "value", c.owner, lastEpoch));
    const registered = registeredBond(history.events, c.owner);
    const a = priceAtTick(c.tickLower, d.methIsToken0);
    const b = priceAtTick(c.tickUpper, d.methIsToken0);
    return {
      key: c.owner,
      name: nameOf(c.owner, d),
      strategy: strategyOf(c.owner, d),
      status,
      statusText: text,
      behind: behindOf(c),
      valueUsd: inUsd(c.value),
      share: shareOf(c.value),
      bond: toNumber(c.bond),
      bondStart:
        registered > 0n || history.complete ? toNumber(registered > c.bond ? registered : c.bond + slash) : null,
      bondSymbol: token1Symbol,
      unitUsd,
      lastSlash: toNumber(slash),
      lastSlashUsd: inUsd(slash),
      lastFeeUsd: inUsd(fee),
      range: c.tickUpper > c.tickLower ? { lo: Math.min(a, b), hi: Math.max(a, b) } : null,
    };
  });

  const ticks = history.ticks.map((h) => ({ t: h.t, p: priceAtTick(h.tick, d.methIsToken0) }));
  return {
    price,
    average,
    series: priceSeries(ticks.length ? ticks : [{ t: now, p: price }], now),
    epochId: s.epochId,
    epochEnd: s.epochEnd,
    ended: now >= s.epochEnd,
    reallocPending: s.reallocPending,
    sharePriceUsd: s.shareSupply > 0n ? inUsd((total * 10n ** 18n) / s.shareSupply) : unitUsd,
    token1Usd: unitUsd,
    vaultUsd: inUsd(total),
    anchorUsd: inUsd(s.anchorValue),
    anchorShare: shareOf(s.anchorValue),
    curators,
    feed: feedOf(history, d, price),
    historyComplete: history.complete,
  };
}
