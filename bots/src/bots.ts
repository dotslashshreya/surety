// One step of each bot. The CLI runs them in a loop; the scenario test calls them directly.
import { erc20Abi, maxUint256, parseEventLogs, type Account, type Address, type Log } from "viem";

import { chainTime, eventCursor, hookRead, revertName, routerAbi, send, spotPrice, type Context } from "./chain.ts";
import { faucetAbi, suretyHookAbi } from "./generated.ts";
import { minAmountOut, priceAtTick, token1ToUsd, usd, usdToWei } from "./math.ts";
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
  type Tracker,
} from "./strategy.ts";

export interface StepResult {
  acted: boolean;
  message: string;
}

const price = (p: number) => Math.round(p).toLocaleString("en-US");

// ---------------------------------------------------------------- curators

export type Strategy = "careful" | "reckless";
export const DEFAULT_HALF_WIDTH: Record<Strategy, number> = { careful: 3000, reckless: 300 };
const MAX_REBALANCES = 3; // maxRebalances in DeploySurety.s.sol

export function curatorBot(ctx: Context, account: Account, strategy: Strategy, halfWidth = DEFAULT_HALF_WIDTH[strategy]) {
  const nextEvents = eventCursor(ctx);
  let tracker: Tracker = emptyTracker;

  return async function step(): Promise<StepResult> {
    for (const event of await nextEvents()) tracker = applyEvent(tracker, account.address, event);
    if (!tracker.registered) {
      throw new Error(`${account.address} is not a curator. Register it first with script/RegisterCurator.s.sol.`);
    }
    const read = hookRead(ctx);
    const [[, , , frozen], reallocPending, twapTick] = await Promise.all([
      ctx.client.readContract({ ...read, functionName: "curatorState", args: [account.address] }),
      ctx.client.readContract({ ...read, functionName: "reallocPending" }),
      ctx.client.readContract({ ...read, functionName: "twapTick", args: [300] }),
    ]);
    const input = {
      tracker,
      twapTick,
      frozen,
      reallocPending,
      halfWidth,
      spacing: ctx.poolKey.tickSpacing,
      maxRebalances: MAX_REBALANCES,
    };
    const decision = strategy === "careful" ? decideCareful(input) : decideReckless(input);
    if (decision.action === "wait") return { acted: false, message: decision.reason };

    const { lower, upper } = decision.range;
    try {
      await send(ctx, account, { ...read, functionName: "setRange", args: [lower, upper] });
    } catch (error) {
      const name = revertName(error);
      if (!name) throw error;
      return { acted: false, message: `wanted a new range (${decision.reason}) but the hook refused: ${name}` };
    }
    const a = priceAtTick(lower, ctx.deployment.methIsToken0);
    const b = priceAtTick(upper, ctx.deployment.methIsToken0);
    return {
      acted: true,
      message: `${decision.reason}: new range ${price(Math.min(a, b))} to ${price(Math.max(a, b))} mUSDC per mETH`,
    };
  };
}

// ---------------------------------------------------------------- keeper

export async function keeperStep(ctx: Context, account: Account): Promise<StepResult> {
  const read = hookRead(ctx);
  const [[epoch, endsAt], reallocPending, now] = await Promise.all([
    ctx.client.readContract({ ...read, functionName: "epochInfo" }),
    ctx.client.readContract({ ...read, functionName: "reallocPending" }),
    chainTime(ctx),
  ]);
  const decision = decideKeeper({ now, epochEndsAt: Number(endsAt), reallocPending });
  if (decision.action === "wait") return { acted: false, message: decision.reason };

  try {
    const receipt = await send(ctx, account, { ...read, functionName: "settle" });
    // If a swap already scored the epoch, epochInfo has moved on to the next one.
    const settled = reallocPending ? epoch - 1n : epoch;
    return { acted: true, message: `settled epoch ${settled}${await describe(ctx, receipt.logs)}` };
  } catch (error) {
    const name = revertName(error);
    if (name === "SpotDeviation") {
      return { acted: false, message: "price moved sharply; settlement opens once spot is near the 5-minute average" };
    }
    if (name === "NothingToSettle") return { acted: false, message: "nothing to settle yet" };
    throw error;
  }
}

/** The freezes, slashes, fees and capital moves in a set of logs, in plain language. */
export async function describe(ctx: Context, logs: Log[]): Promise<string> {
  const { methIsToken0, hook, careful, reckless } = ctx.deployment;
  const p = await spotPrice(ctx);
  const dollars = (x: bigint) => usd(token1ToUsd(x, methIsToken0, p));
  const who = (a: Address) =>
    a.toLowerCase() === careful.toLowerCase() ? "Careful" : a.toLowerCase() === reckless.toLowerCase() ? "Reckless" : a;

  const ours = logs.filter((l) => l.address.toLowerCase() === hook.toLowerCase());
  const parts: string[] = [];
  for (const log of parseEventLogs({ abi: suretyHookAbi, logs: ours })) {
    if (log.eventName === "CuratorFrozen") parts.push(`${who(log.args.curator)} frozen by the breaker`);
    if (log.eventName === "CuratorSlashed") parts.push(`${who(log.args.curator)} slashed ${dollars(log.args.amount)}`);
    if (log.eventName === "PerformanceFeePaid") {
      parts.push(`${who(log.args.curator)} earned a ${dollars(log.args.value)} fee`);
    }
    if (log.eventName === "Reallocated") {
      parts.push(`${dollars(log.args.value)} moved from ${who(log.args.from)} to ${who(log.args.to)}`);
    }
    if (log.eventName === "SettleRewardPaid") parts.push(`caller reward ${dollars(log.args.amount)}`);
  }
  return parts.length ? `: ${parts.join(", ")}` : "";
}

// ---------------------------------------------------------------- market

/**
 * Wait until `read` returns at least `atLeast`. A public RPC spreads calls over several servers, and right after a mint
 * or approval the next call can land on one that hasn't seen it yet, making the swap look like it would revert.
 */
async function seen(read: () => Promise<bigint>, atLeast: bigint) {
  for (let i = 0; i < 30 && (await read()) < atLeast; i++) await new Promise((r) => setTimeout(r, 1000));
}

/** Swap `amountIn` of one token for the other. The faucet owner mints itself tokens if it runs short. */
export async function swap(ctx: Context, account: Account, buyMeth: boolean, amountIn: bigint, tolerance: number) {
  const d = ctx.deployment;
  const tokenIn = buyMeth ? d.musdc : d.meth;
  const token = { address: tokenIn, abi: erc20Abi } as const;

  const balance = await ctx.client.readContract({ ...token, functionName: "balanceOf", args: [account.address] });
  // Top up with a margin: right after a swap, a lagging RPC server can still report the balance from before it.
  if (balance < amountIn * 3n) {
    const owner = await ctx.client.readContract({ address: d.faucet, abi: faucetAbi, functionName: "owner" });
    if (owner.toLowerCase() !== account.address.toLowerCase()) {
      throw new Error(`${account.address} is out of tokens and is not the faucet owner.`);
    }
    const topUp = amountIn * 20n;
    await send(ctx, account, {
      address: d.faucet,
      abi: faucetAbi,
      functionName: "ownerMint",
      args: [account.address, buyMeth ? 0n : topUp, buyMeth ? topUp : 0n],
    });
    await seen(() => ctx.client.readContract({ ...token, functionName: "balanceOf", args: [account.address] }), amountIn);
  }
  const allowance = await ctx.client.readContract({
    ...token,
    functionName: "allowance",
    args: [account.address, d.swapRouter],
  });
  if (allowance < amountIn) {
    await send(ctx, account, { ...token, functionName: "approve", args: [d.swapRouter, maxUint256] });
    await seen(
      () => ctx.client.readContract({ ...token, functionName: "allowance", args: [account.address, d.swapRouter] }),
      amountIn,
    );
  }

  const minOut = minAmountOut(amountIn, buyMeth, await spotPrice(ctx), tolerance);
  const zeroForOne = tokenIn.toLowerCase() === ctx.poolKey.currency0.toLowerCase();
  const deadline = BigInt((await chainTime(ctx)) + 3600);
  return send(ctx, account, {
    address: d.swapRouter,
    abi: routerAbi,
    functionName: "swapExactTokensForTokens",
    args: [amountIn, minOut, zeroForOne, ctx.poolKey, "0x", account.address, deadline],
  });
}

export interface MarketOptions {
  minUsd: number;
  maxUsd: number;
  /** Price to lean towards. Defaults to the price at the first trade. */
  target?: number;
}

export function marketBot(ctx: Context, account: Account, options: MarketOptions) {
  let target = options.target;
  let lastSeen: number | undefined; // the price right after our previous trade

  return async function step(): Promise<StepResult> {
    const before = await spotPrice(ctx);
    target = nextTarget(before, lastSeen, target);
    const trade = marketTrade(before, target, options.minUsd, options.maxUsd);
    const receipt = await swap(ctx, account, trade.buyMeth, usdToWei(trade.usd, !trade.buyMeth, before), 0.05);
    const after = await spotPrice(ctx);
    lastSeen = after;
    const side = trade.buyMeth ? "bought" : "sold";
    // A swap can be the one that ends an epoch or trips the breaker, so report anything it set off.
    const effects = await describe(ctx, receipt.logs);
    const message = `${side} ${usd(trade.usd)} of mETH, price ${price(before)} → ${price(after)}${effects}`;
    return { acted: true, message };
  };
}

/** Move the pool price by `percent` (negative: mETH falls) with a few large swaps. */
export async function shock(ctx: Context, account: Account, percent: number): Promise<StepResult> {
  const read = hookRead(ctx);
  const start = await spotPrice(ctx);
  const target = start * (1 + percent / 100);
  const falling = percent < 0;
  const vault = await ctx.client.readContract({ ...read, functionName: "totalValue" });

  const vaultUsd = token1ToUsd(vault, ctx.deployment.methIsToken0, start);
  let chunk = vaultUsd * 0.02;
  let now = start;
  let swaps = 0;
  while (!shockReached(now, target, falling)) {
    if (++swaps > 60) throw new Error(`Price only reached ${price(now)} after 60 swaps.`);
    await swap(ctx, account, !falling, usdToWei(chunk, falling, now), 0.5);
    const after = await spotPrice(ctx);
    chunk = nextShockChunk(chunk, now, after, target, vaultUsd * 0.04);
    now = after;
  }
  const count = `${swaps} swap${swaps === 1 ? "" : "s"}`;
  return { acted: true, message: `price moved ${price(start)} → ${price(now)} mUSDC per mETH in ${count}` };
}
