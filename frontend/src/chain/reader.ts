// One consistent snapshot of the pool: every read is pinned to the same block.
import { encodeAbiParameters, encodePacked, keccak256, numberToHex, parseAbi, type Hex, type PublicClient } from "viem";

import { suretyHookAbi, suretySharesAbi } from "../../../bots/src/generated.ts";
import type { Deployment } from "./config";
import {
  curatorSlots,
  decodeCurator,
  FG0_START_SLOT,
  FG1_START_SLOT,
  MAX_CURATORS,
  THIN0_SLOT,
  THIN1_SLOT,
  type RawCurator,
} from "./layout";
import { mathLibrary } from "./library";

const extsloadAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

const SHORT_TWAP = 300; // seconds: the window the breaker and the guardrails use
const ANCHOR_SALT = 3;
const FULL_RANGE = 887_220; // the furthest usable tick at spacing 60

export interface CuratorSnapshot extends RawCurator {
  slot: number;
  /** Slice value at the 5-minute average, as the breaker computes it (token1). */
  value: bigint;
  /** Its full-range benchmark at the same price; 0 while it holds no slice. */
  bench: bigint;
}

export interface Snapshot {
  blockNumber: bigint;
  blockTime: number;
  poolId: Hex;
  epochId: number;
  epochEnd: number;
  reallocPending: boolean;
  openBatch: bigint;
  markSqrtPrice: bigint;
  spotTick: number;
  twapTick: number;
  /** At the 5-minute average (token1). */
  anchorValue: bigint;
  reserveValue: bigint;
  shareSupply: bigint;
  curators: CuratorSnapshot[];
}

type PoolKey = readonly [`0x${string}`, `0x${string}`, number, number, `0x${string}`];

function poolIdOf(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [...key],
    ),
  );
}

export async function readPool(client: PublicClient, d: Deployment): Promise<Snapshot> {
  const block = await client.getBlock();
  const blockNumber = block.number!;
  const hook = { address: d.hook, abi: suretyHookAbi, blockNumber } as const;
  const math = mathLibrary(client, d.suretyMath, blockNumber);

  const word = async (slot: bigint): Promise<Hex> =>
    (await client.getStorageAt({ address: d.hook, slot: numberToHex(slot, { size: 32 }), blockNumber })) ?? "0x0";

  const [key, epochInfo, reallocPending, openBatch, markSqrtPrice, twapTick, shareSupply, reserve0, reserve1] =
    await Promise.all([
      client.readContract({ ...hook, functionName: "poolKey" }),
      client.readContract({ ...hook, functionName: "epochInfo" }),
      client.readContract({ ...hook, functionName: "reallocPending" }),
      client.readContract({ ...hook, functionName: "openBatch" }),
      client.readContract({ ...hook, functionName: "markSqrtPrice" }),
      client.readContract({ ...hook, functionName: "twapTick", args: [SHORT_TWAP] }),
      client.readContract({ address: d.shares, abi: suretySharesAbi, functionName: "totalSupply", blockNumber }),
      client.readContract({ ...hook, functionName: "reserve0" }),
      client.readContract({ ...hook, functionName: "reserve1" }),
    ]);

  // The pool's slot0 and fee growth, read from the PoolManager the way v4's StateLibrary does.
  const poolId = poolIdOf(key);
  const stateSlot = BigInt(keccak256(encodePacked(["bytes32", "uint256"], [poolId, 6n])));
  const poolWord = (offset: bigint) =>
    client.readContract({
      address: d.poolManager,
      abi: extsloadAbi,
      functionName: "extsload",
      args: [numberToHex(stateSlot + offset, { size: 32 })],
      blockNumber,
    });

  const [slot0, global0, global1, thin0, thin1, fg0Start, fg1Start, rawCurators, sqrtTwap] = await Promise.all([
    poolWord(0n),
    poolWord(1n).then(BigInt),
    poolWord(2n).then(BigInt),
    word(THIN0_SLOT).then(BigInt),
    word(THIN1_SLOT).then(BigInt),
    word(FG0_START_SLOT).then(BigInt),
    word(FG1_START_SLOT).then(BigInt),
    Promise.all(
      Array.from({ length: MAX_CURATORS }, async (_, i) => decodeCurator(await Promise.all(curatorSlots(i).map(word)))),
    ),
    math.sqrtAtTick(twapTick),
  ]);
  const spotTick = Number(BigInt.asIntN(24, BigInt(slot0) >> 160n));

  const position = (owner: number, tickLower: number, tickUpper: number, extra0: bigint, extra1: bigint) =>
    math.livePositionValue({
      poolManager: d.poolManager,
      poolId,
      owner: d.hook,
      tickLower,
      tickUpper,
      salt: owner,
      extra0,
      extra1,
      sqrtP: sqrtTwap,
    });
  // Fee growth is allowed to wrap, so differences are taken modulo 2^256.
  const since = (now: bigint, then: bigint) => BigInt.asUintN(256, now - then);
  // The benchmark counts the pool's fee growth less what the guard leaves out, as SuretyMath.benchGrowth does.
  const fg0 = since(global0, thin0);
  const fg1 = since(global1, thin1);

  const curators = await Promise.all(
    rawCurators.map(async (c, slot): Promise<CuratorSnapshot | null> => {
      if (BigInt(c.owner) === 0n) return null;
      const value =
        c.liquidity > 0n
          ? await position(slot, c.tickLower, c.tickUpper, c.idle0, c.idle1)
          : await math.looseValue(sqrtTwap, c.idle0, c.idle1);
      let bench = 0n;
      if (c.active && c.v0 > 0n) {
        // A frozen slice's benchmark stopped earning fees when it was frozen.
        const g0 = c.frozen ? c.fg0Freeze : fg0;
        const g1 = c.frozen ? c.fg1Freeze : fg1;
        bench = await math.benchmark(c.v0, markSqrtPrice, sqrtTwap, since(g0, fg0Start), since(g1, fg1Start));
      }
      return { ...c, slot, value, bench };
    }),
  );

  const [anchorLiquidity, reserveValue] = await Promise.all([
    client.readContract({ ...hook, functionName: "anchorLiquidity" }),
    math.looseValue(sqrtTwap, reserve0, reserve1),
  ]);
  const anchorValue = anchorLiquidity > 0n ? await position(ANCHOR_SALT, -FULL_RANGE, FULL_RANGE, 0n, 0n) : 0n;

  return {
    blockNumber,
    blockTime: Number(block.timestamp),
    poolId,
    epochId: Number(epochInfo[0]),
    epochEnd: Number(epochInfo[1]),
    reallocPending,
    openBatch,
    markSqrtPrice,
    spotTick,
    twapTick,
    anchorValue,
    reserveValue,
    shareSupply,
    curators: curators.filter((c): c is CuratorSnapshot => c !== null),
  };
}
