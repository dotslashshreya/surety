// The hook's storage the dashboard reads. There is no view for a curator's raw fields (the hook is close to the
// 24 KB deploy limit), so they are read straight from storage. test/SuretyDashboard.t.sol pins these slots and
// the packing: if a contract change moves them, that test fails.
import { getAddress, type Address, type Hex } from "viem";

export const CURATORS_SLOT = 138n;
export const SLOTS_PER_CURATOR = 9n;
export const MAX_CURATORS = 3;
export const FG0_START_SLOT = 167n;
export const FG1_START_SLOT = 168n;
/** Fee growth the benchmark leaves out (SuretyMath.BenchGuard), from swaps through a thinner pool than the vault. */
export const THIN0_SLOT = 179n;
export const THIN1_SLOT = 180n;

export interface RawCurator {
  owner: Address;
  active: boolean;
  exiting: boolean;
  frozen: boolean;
  needsRearm: boolean;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  bond: bigint;
  idle0: bigint;
  idle1: bigint;
  v0: bigint;
  lastExcess: bigint;
  fg0Freeze: bigint;
  fg1Freeze: bigint;
}

export function curatorSlots(index: number): bigint[] {
  const base = CURATORS_SLOT + SLOTS_PER_CURATOR * BigInt(index);
  return Array.from({ length: Number(SLOTS_PER_CURATOR) }, (_, k) => base + BigInt(k));
}

/** Decode the nine storage words of one `Curator`. Solidity packs the first fields from the low end of each word. */
export function decodeCurator(words: readonly Hex[]): RawCurator {
  if (words.length !== Number(SLOTS_PER_CURATOR)) throw new Error("A curator is nine storage words.");
  const w = words.map((x) => BigInt(x));
  const bits = (word: bigint, offset: number, size: number) => (word >> BigInt(offset)) & ((1n << BigInt(size)) - 1n);
  return {
    owner: getAddress(`0x${bits(w[0], 0, 160).toString(16).padStart(40, "0")}`),
    active: bits(w[0], 160, 8) !== 0n,
    exiting: bits(w[0], 168, 8) !== 0n,
    frozen: bits(w[0], 176, 8) !== 0n,
    needsRearm: bits(w[0], 184, 8) !== 0n,
    tickLower: Number(BigInt.asIntN(24, bits(w[0], 192, 24))),
    tickUpper: Number(BigInt.asIntN(24, bits(w[0], 216, 24))),
    liquidity: bits(w[1], 128, 128),
    bond: w[2],
    idle0: w[3],
    idle1: w[4],
    v0: w[5],
    lastExcess: BigInt.asIntN(256, w[6]),
    fg0Freeze: w[7],
    fg1Freeze: w[8],
  };
}
