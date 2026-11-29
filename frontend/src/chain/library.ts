// Calls to the deployed SuretyMath library: the same code the hook's breaker and scoring run, so the dashboard's
// numbers can't drift from the contract's. Its view and pure functions can be called directly.
import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  keccak256,
  parseAbi,
  slice,
  toBytes,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";

const abi = parseAbi([
  "function sqrtAtTick(int24) pure returns (uint160)",
  "function benchmark(uint256, uint160, uint160, uint256, uint256) pure returns (uint256)",
  "function positionValue(uint160, int24, int24, uint128, uint256, uint256) pure returns (uint256)",
]);

// A library's selectors spell out type names (IPoolManager), which viem can't derive from an ABI.
const LIVE_SIGNATURE = "livePositionValue(IPoolManager,bytes32,address,int24,int24,bytes32,uint256,uint256,uint160)";
export const LIVE_SELECTOR = slice(keccak256(toBytes(LIVE_SIGNATURE)), 0, 4);
const LIVE_ARGS = [
  { type: "address" },
  { type: "bytes32" },
  { type: "address" },
  { type: "int24" },
  { type: "int24" },
  { type: "bytes32" },
  { type: "uint256" },
  { type: "uint256" },
  { type: "uint160" },
] as const;

export interface LivePosition {
  poolManager: Address;
  poolId: Hex;
  owner: Address;
  tickLower: number;
  tickUpper: number;
  salt: number;
  extra0: bigint;
  extra1: bigint;
  sqrtP: bigint;
}

export function mathLibrary(client: PublicClient, address: Address, blockNumber: bigint) {
  const base = { address, abi, blockNumber } as const;
  return {
    sqrtAtTick: (tick: number) => client.readContract({ ...base, functionName: "sqrtAtTick", args: [tick] }),

    benchmark: (v0: bigint, sqrtP0: bigint, sqrtP1: bigint, dg0: bigint, dg1: bigint) =>
      client.readContract({ ...base, functionName: "benchmark", args: [v0, sqrtP0, sqrtP1, dg0, dg1] }),

    /** Value at `sqrtP` of loose tokens, with no position in the pool. */
    looseValue: (sqrtP: bigint, amount0: bigint, amount1: bigint) =>
      client.readContract({ ...base, functionName: "positionValue", args: [sqrtP, 0, 0, 0n, amount0, amount1] }),

    /** Value at `sqrtP` of a live position, its uncollected fees, and the loose tokens beside it. */
    async livePositionValue(p: LivePosition): Promise<bigint> {
      const args = encodeAbiParameters(LIVE_ARGS, [
        p.poolManager,
        p.poolId,
        p.owner,
        p.tickLower,
        p.tickUpper,
        `0x${p.salt.toString(16).padStart(64, "0")}`,
        p.extra0,
        p.extra1,
        p.sqrtP,
      ]);
      const { data } = await client.call({ to: address, data: concat([LIVE_SELECTOR, args]), blockNumber });
      if (!data) throw new Error("SuretyMath returned nothing: check the deployment's suretyMath address.");
      return decodeAbiParameters([{ type: "uint256" }], data)[0];
    },
  };
}
