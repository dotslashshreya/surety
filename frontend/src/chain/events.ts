// The hook's events and the pool's swaps. The newest blocks are read first, so the page can show the pool at once;
// the rest are read in the background from both ends: the deployment's end holds the curators' registrations and the
// first epochs, the newest end what happened lately.
import { parseAbiItem, type Address, type Hex, type Log, type PublicClient } from "viem";

import { suretyHookAbi } from "../../../bots/src/generated.ts";
import type { Deployment } from "./config";

const SWAP = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);
const INITIALIZE = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
);

const BLOCKS_PER_QUERY = 1_000n; // the public Unichain Sepolia RPC refuses log queries over 1,000 blocks
// A public RPC spreads calls over several servers, and one can be a block or two behind the one that reported the
// newest block: it then refuses logs up to that block. On a live chain, read up to a few blocks short of the newest.
// Not on local Anvil, which mines a block only when a transaction arrives.
const HEAD_LAG = 3n;
const KEEP_SWAPS = 400; // enough for the header's price line
// The price line covers the last 30 minutes, and its 5-minute average looks further back. Swaps older than this
// can't change it, so they aren't read: with no swap since, the price has stood still at today's.
const PRICE_LOOKBACK = 3600; // seconds

export interface Pacing {
  /** Milliseconds between log queries for older blocks: the public RPC refuses more than about one a second. */
  gap: number;
  /** The first wait after a refusal, in milliseconds; it doubles with each refusal in a row, up to a minute. */
  backoff: number;
}
const PACING: Pacing = { gap: 1_000, backoff: 5_000 };

export interface HookEvent {
  name: string;
  args: Record<string, bigint | number | Address>;
  time: number;
  key: string;
}

export interface TickAt {
  t: number;
  tick: number;
}

export interface History {
  events: HookEvent[];
  ticks: TickAt[];
  /** False while older blocks are still being read: until then, older events may be missing. */
  complete: boolean;
}

interface Found {
  events: HookEvent[];
  ticks: TickAt[];
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A store of the pool's history. `sync` reads the blocks since its last call (on the first call, only the newest
 * ones) and starts reading the rest in the background; `subscribe` hears about every change. It starts over if the
 * chain was rewound (the demo's Reset).
 */
export function createHistory(client: PublicClient, d: Deployment, pacing: Pacing = PACING) {
  const start = BigInt(d.startBlock);
  const times = new Map<bigint, number>();
  const listeners = new Set<() => void>();
  let run = 0; // bumped when the chain is rewound: reads begun before that are dropped
  let begun = false;
  // Blocks `start` to `low - 1` and `bottom` to `top` have been read; the gap between is read in the background.
  let low = -1n;
  let bottom = -1n;
  let top = -1n;
  let topHash: Hex | null = null;
  let headBlock = 0n; // the newest block at the first reading, and its time
  let headTime = 0;
  let pricesFrom: bigint | null = null; // ranges ending before this block are read without their swaps
  let early: Found = { events: [], ticks: [] }; // from `start` up
  let late: Found = { events: [], ticks: [] }; // from `bottom` up
  let poolId: Hex = "0x";
  let current: History = { events: [], ticks: [], complete: false };
  let queue: Promise<unknown> = Promise.resolve();
  let filling: { run: number; done: Promise<void> } | null = null;

  function publish() {
    const ticks = [...early.ticks, ...late.ticks];
    current = {
      events: [...early.events, ...late.events],
      ticks: ticks.length > KEEP_SWAPS ? ticks.slice(-KEEP_SWAPS) : ticks,
      complete: begun && low >= bottom,
    };
    for (const listener of listeners) listener();
  }

  function reset() {
    run++;
    begun = false;
    low = bottom = top = -1n;
    topHash = null;
    pricesFrom = null;
    early = { events: [], ticks: [] };
    late = { events: [], ticks: [] };
    times.clear();
    publish();
  }

  async function timeOf(log: Log): Promise<number> {
    // Anvil and recent nodes put the block's time on each log; others need the block.
    const stamped = (log as { blockTimestamp?: Hex | bigint }).blockTimestamp;
    if (stamped !== undefined) return Number(stamped);
    const n = log.blockNumber!;
    let t = times.get(n);
    if (t === undefined) {
      t = Number((await client.getBlock({ blockNumber: n })).timestamp);
      times.set(n, t);
    }
    return t;
  }

  /** The hook's events in blocks `from` to `to`, and the pool's prices there if `prices`. */
  async function read(from: bigint, to: bigint, prices: boolean): Promise<Found> {
    const range = { fromBlock: from, toBlock: to } as const;
    const id = poolId;
    const [hookLogs, swapLogs, initLogs] = await Promise.all([
      client.getContractEvents({ address: d.hook, abi: suretyHookAbi, ...range }),
      prices ? client.getLogs({ address: d.poolManager, event: SWAP, args: { id }, ...range }) : Promise.resolve([]),
      // The pool's first price, set in the deployment's own blocks.
      prices && from <= start
        ? client.getLogs({ address: d.poolManager, event: INITIALIZE, args: { id }, ...range })
        : Promise.resolve([]),
    ]);
    const found: Found = { events: [], ticks: [] };
    for (const log of hookLogs) {
      found.events.push({
        name: log.eventName,
        args: log.args as HookEvent["args"],
        time: await timeOf(log),
        key: `${log.blockNumber}-${log.logIndex}`,
      });
    }
    for (const log of initLogs) found.ticks.push({ t: await timeOf(log), tick: log.args.tick! });
    for (const log of swapLogs.slice(-KEEP_SWAPS)) found.ticks.push({ t: await timeOf(log), tick: log.args.tick! });
    return found;
  }

  async function syncOnce(): Promise<History> {
    const latest = await client.getBlock();
    const lag = d.chainId === 31337 || latest.number! < HEAD_LAG ? 0n : HEAD_LAG;
    const head = lag ? await client.getBlock({ blockNumber: latest.number! - lag }) : latest;
    const newest = head.number!;
    if (topHash !== null) {
      const same = top <= newest && (await client.getBlock({ blockNumber: top })).hash === topHash;
      if (!same) reset();
    }
    if (!begun) {
      begun = true;
      low = start;
      bottom = max(start, newest - BLOCKS_PER_QUERY + 1n);
      top = bottom - 1n;
      headBlock = newest;
      headTime = Number(head.timestamp);
    }
    while (top < newest) {
      const from = top + 1n;
      const to = min(from + BLOCKS_PER_QUERY - 1n, newest);
      const found = await read(from, to, true);
      top = to;
      topHash = null; // known again once the whole step has been read
      late = { events: [...late.events, ...found.events], ticks: [...late.ticks, ...found.ticks] };
      publish();
    }
    top = newest;
    topHash = head.hash!;
    if (current.complete !== (low >= bottom)) publish();
    void fillGap();
    return current;
  }

  /** The first block young enough for its swaps to matter, from the chain's average block time. */
  async function findPricesFrom(): Promise<bigint> {
    const first = await client.getBlock({ blockNumber: start });
    const blocks = Number(headBlock - start);
    const seconds = headTime - Number(first.timestamp);
    if (blocks <= 0 || seconds <= 0) return start;
    return headBlock - BigInt(Math.ceil((PRICE_LOOKBACK * blocks) / seconds));
  }

  /** Reads the blocks between `low` and `bottom`, one range at a time, alternately from each end. */
  function fillGap(): Promise<void> {
    if (low >= bottom) return Promise.resolve();
    if (filling?.run === run) return filling.done;
    const mine = run;
    const done = (async () => {
      let fromStart = true;
      let wait = 0;
      while (run === mine && low < bottom) {
        const [from, to] = fromStart
          ? [low, min(low + BLOCKS_PER_QUERY, bottom) - 1n]
          : [max(low, bottom - BLOCKS_PER_QUERY), bottom - 1n];
        let found: Found;
        try {
          if (pricesFrom === null) {
            const first = await findPricesFrom();
            if (run !== mine) return;
            pricesFrom = first;
          }
          found = await read(from, to, to >= pricesFrom);
        } catch {
          // Most likely the RPC's rate limit: wait, longer each time, and ask again.
          wait = wait === 0 ? pacing.backoff : Math.min(wait * 2, 60_000);
          await sleep(wait);
          continue;
        }
        if (run !== mine) return;
        wait = 0;
        if (fromStart) {
          early = { events: [...early.events, ...found.events], ticks: [...early.ticks, ...found.ticks] };
          low = to + 1n;
        } else {
          late = { events: [...found.events, ...late.events], ticks: [...found.ticks, ...late.ticks] };
          bottom = from;
        }
        publish();
        fromStart = !fromStart;
        await sleep(pacing.gap);
      }
    })().finally(() => {
      if (filling?.done === done) filling = null;
    });
    filling = { run: mine, done };
    return done;
  }

  return {
    /** Reads the blocks since the last call. Calls run one after another, so no block is read twice. */
    sync(id: Hex): Promise<History> {
      poolId = id;
      const next = queue.then(syncOnce, syncOnce);
      queue = next.catch(() => {});
      return next;
    },
    /** Resolves once every block since the deployment has been read (after a first `sync`). */
    async loaded(): Promise<History> {
      await queue;
      while (begun && !current.complete) await fillGap();
      return current;
    },
    read: (): History => current,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type HistoryStore = ReturnType<typeof createHistory>;
