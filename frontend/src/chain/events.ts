// The hook's events and the pool's swaps, fetched incrementally.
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
}

/** A store that only asks for new blocks, and starts over if the chain was rewound (the demo's Reset). */
export function createHistory(client: PublicClient, d: Deployment, poolId: Hex) {
  let next = BigInt(d.startBlock);
  let lastHash: Hex | null = null;
  let events: HookEvent[] = [];
  let ticks: TickAt[] = [];
  const times = new Map<bigint, number>();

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

  function reset() {
    next = BigInt(d.startBlock);
    lastHash = null;
    events = [];
    ticks = [];
    times.clear();
  }

  async function sync(): Promise<History> {
    const latest = await client.getBlock();
    const lag = d.chainId === 31337 || latest.number! < HEAD_LAG ? 0n : HEAD_LAG;
    const head = lag ? await client.getBlock({ blockNumber: latest.number! - lag }) : latest;
    if (lastHash !== null) {
      const same = next - 1n <= head.number! && (await client.getBlock({ blockNumber: next - 1n })).hash === lastHash;
      if (!same) reset();
    }
    while (next <= head.number!) {
      const to = next + BLOCKS_PER_QUERY - 1n < head.number! ? next + BLOCKS_PER_QUERY - 1n : head.number!;
      const range = { fromBlock: next, toBlock: to } as const;
      const [hookLogs, swapLogs, initLogs] = await Promise.all([
        client.getContractEvents({ address: d.hook, abi: suretyHookAbi, ...range }),
        client.getLogs({ address: d.poolManager, event: SWAP, args: { id: poolId }, ...range }),
        ticks.length === 0
          ? client.getLogs({ address: d.poolManager, event: INITIALIZE, args: { id: poolId }, ...range })
          : Promise.resolve([]),
      ]);
      for (const log of hookLogs) {
        events.push({
          name: log.eventName,
          args: log.args as HookEvent["args"],
          time: await timeOf(log),
          key: `${log.blockNumber}-${log.logIndex}`,
        });
      }
      for (const log of initLogs) ticks.push({ t: await timeOf(log), tick: log.args.tick! });
      for (const log of swapLogs.slice(-KEEP_SWAPS)) ticks.push({ t: await timeOf(log), tick: log.args.tick! });
      next = to + 1n;
    }
    lastHash = head.hash!;
    if (ticks.length > KEEP_SWAPS) ticks = ticks.slice(-KEEP_SWAPS);
    return { events, ticks };
  }

  return { sync };
}
