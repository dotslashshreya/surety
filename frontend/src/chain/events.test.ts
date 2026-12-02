// The history store against a fake chain: newest blocks first, the rest in the background, no block read twice.
import type { Hex, PublicClient } from "viem";
import { describe, expect, it } from "vitest";

import type { Deployment } from "./config";
import { createHistory as create } from "./events";

const POOL: Hex = "0x01";
const createHistory = (client: PublicClient, d: Deployment) => create(client, d, { gap: 0, backoff: 0 });

interface Call {
  kind: string;
  from: bigint;
  to: bigint;
}

/** A chain with one block a second (block n's time is n), hook events and swaps at the given blocks. */
function fakeChain(opts: { head: bigint; hook: bigint[]; swaps?: bigint[]; init?: bigint[] }) {
  const chain = { head: opts.head, fork: "a", hook: opts.hook, swaps: opts.swaps ?? [], init: opts.init ?? [], refuse: 0 };
  const calls: Call[] = [];
  const within = (b: bigint, from: bigint, to: bigint) => b >= from && b <= to;
  const range = (kind: string, from: bigint, to: bigint) => {
    // What the public Unichain Sepolia RPC refuses.
    if (to - from + 1n > 1_000n) throw new Error(`range of ${to - from + 1n} blocks`);
    if (to > chain.head) throw new Error("block range extends beyond current head block");
    if (chain.refuse > 0) {
      chain.refuse--;
      throw new Error("Your IP has exceeded its request rate limit.");
    }
    calls.push({ kind, from, to });
  };
  const client = {
    async getBlock(q?: { blockNumber?: bigint }) {
      const n = q?.blockNumber ?? chain.head;
      if (n > chain.head) throw new Error("no such block");
      return { number: n, hash: `0x${chain.fork}${n.toString(16)}`, timestamp: n };
    },
    async getContractEvents({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) {
      range("hook", fromBlock, toBlock);
      return chain.hook
        .filter((b) => within(b, fromBlock, toBlock))
        .map((b) => ({
          eventName: "EpochSettled",
          args: { epochId: b, fork: chain.fork },
          blockNumber: b,
          logIndex: 0,
          blockTimestamp: b,
        }));
    },
    async getLogs({ event, fromBlock, toBlock }: { event: { name: string }; fromBlock: bigint; toBlock: bigint }) {
      range(event.name, fromBlock, toBlock);
      const blocks = event.name === "Swap" ? chain.swaps : chain.init;
      return blocks
        .filter((b) => within(b, fromBlock, toBlock))
        .map((b) => ({ args: { tick: Number(b) }, blockNumber: b, logIndex: 0, blockTimestamp: b }));
    },
  };
  return { client: client as unknown as PublicClient, calls, chain };
}

const deployment = (startBlock: number, chainId = 1301) =>
  ({ startBlock, chainId, hook: "0x0a", poolManager: "0x0b" }) as unknown as Deployment;

const blocksOf = (events: { args: Record<string, unknown> }[]) => events.map((e) => e.args.epochId);

describe("the pool's history", () => {
  const hook = [10_200n, 15_000n, 30_000n, 49_500n, 49_990n];

  it("reads only the newest blocks before the first reading returns", async () => {
    const { client, calls } = fakeChain({ head: 50_000n, hook });
    const first = await createHistory(client, deployment(10_000)).sync(POOL);
    expect(first.complete).toBe(false);
    // Up to three blocks short of the head, which a lagging RPC server may not have yet.
    expect(blocksOf(first.events)).toEqual([49_500n, 49_990n]);
    expect(calls[0]).toEqual({ kind: "hook", from: 48_998n, to: 49_997n });
  });

  it("fills in the rest back to the deployment, without reading a block twice", async () => {
    const { client, calls } = fakeChain({ head: 50_000n, hook });
    const store = createHistory(client, deployment(10_000));
    const seen: number[] = [];
    store.subscribe(() => seen.push(store.read().events.length));
    await store.sync(POOL);
    const all = await store.loaded();
    expect(all.complete).toBe(true);
    expect(blocksOf(all.events)).toEqual(hook);
    expect(seen.length).toBeGreaterThan(2); // the page heard about each range as it arrived

    const read = calls.filter((c) => c.kind === "hook").sort((a, b) => (a.from < b.from ? -1 : 1));
    expect(read[0].from).toBe(10_000n);
    expect(read.at(-1)!.to).toBe(49_997n);
    for (let i = 1; i < read.length; i++) expect(read[i].from).toBe(read[i - 1].to + 1n);
  });

  it("reads from both ends, so the registrations and first epochs arrive early", async () => {
    const { client, calls } = fakeChain({ head: 50_000n, hook });
    const store = createHistory(client, deployment(10_000));
    const firstSeen = new Map<bigint, number>();
    let step = 0;
    store.subscribe(() => {
      step++;
      for (const b of blocksOf(store.read().events)) if (!firstSeen.has(b as bigint)) firstSeen.set(b as bigint, step);
    });
    await store.sync(POOL);
    await store.loaded();
    const hookCalls = calls.filter((c) => c.kind === "hook");
    expect(hookCalls[1]).toEqual({ kind: "hook", from: 10_000n, to: 10_999n }); // right after the newest blocks
    expect(hookCalls[2]).toEqual({ kind: "hook", from: 47_998n, to: 48_997n });
    expect(firstSeen.get(10_200n)).toBe(2);
    expect(firstSeen.get(15_000n)!).toBeLessThan(firstSeen.get(30_000n)!);
  });

  it("waits and asks again when the RPC refuses, without losing a range", async () => {
    const { client, chain } = fakeChain({ head: 50_000n, hook });
    const store = createHistory(client, deployment(10_000));
    await store.sync(POOL);
    chain.refuse = 5;
    expect(blocksOf((await store.loaded()).events)).toEqual(hook);
  });

  it("keeps reading new blocks as they arrive, and older ones keep their place", async () => {
    const { client, chain } = fakeChain({ head: 50_000n, hook });
    const store = createHistory(client, deployment(10_000));
    await store.sync(POOL);
    chain.head = 53_500n;
    chain.hook = [...hook, 52_000n];
    await store.sync(POOL);
    expect(blocksOf((await store.loaded()).events)).toEqual([...hook, 52_000n]);
  });

  it("never reads a range twice when readings overlap", async () => {
    const { client, chain } = fakeChain({ head: 50_000n, hook });
    const store = createHistory(client, deployment(10_000));
    const first = store.sync(POOL);
    chain.head = 51_000n;
    chain.hook = [...hook, 50_500n];
    await Promise.all([first, store.sync(POOL), store.sync(POOL)]);
    const keys = (await store.loaded()).events.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBe(6);
  });

  it("reads swaps only from the last hour, all the price line can use", async () => {
    const swaps = Array.from({ length: 80 }, (_, i) => 10_000n + BigInt(i) * 500n); // one every 500 blocks
    const { client, calls } = fakeChain({ head: 50_000n, hook, swaps });
    const store = createHistory(client, deployment(10_000));
    await store.sync(POOL);
    const all = await store.loaded();
    const hourAgo = 49_997n - 3_600n; // one block a second
    for (const c of calls.filter((c) => c.kind === "Swap")) expect(c.to).toBeGreaterThanOrEqual(hourAgo);
    expect(all.ticks[0].t).toBeLessThanOrEqual(49_997 - 1_800 - 300); // the line's start and its average's window
    expect(all.ticks.at(-1)!.t).toBe(49_500);
    expect(all.ticks.map((t) => t.t)).toEqual([...all.ticks.map((t) => t.t)].sort((x, y) => x - y));
  });

  it("starts the price line at the pool's first price when nothing has swapped", async () => {
    const { client } = fakeChain({ head: 12_000n, hook: [], init: [10_001n] });
    const store = createHistory(client, deployment(10_000));
    await store.sync(POOL);
    expect((await store.loaded()).ticks).toEqual([{ t: 10_001, tick: 10_001 }]);
  });

  it("starts over when the chain is rewound, as the local demo's Reset does", async () => {
    const { client, chain } = fakeChain({ head: 900n, hook: [100n, 800n] });
    const store = createHistory(client, deployment(0, 31337));
    expect(blocksOf((await store.sync(POOL)).events)).toEqual([100n, 800n]);
    chain.head = 500n;
    chain.fork = "b";
    chain.hook = [100n, 300n];
    const after = await store.sync(POOL);
    expect(after.events.map((e) => e.args.fork)).toEqual(["b", "b"]);
    expect(blocksOf(after.events)).toEqual([100n, 300n]);
    expect(after.complete).toBe(true);
  });
});
