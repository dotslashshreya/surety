// Everything the bots read from and send to the chain.
import { readFileSync } from "node:fs";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  encodePacked,
  http,
  keccak256,
  parseAbi,
  type Abi,
  type Account,
  type Address,
  type PublicClient,
  type TransactionReceipt,
} from "viem";

import { suretyHookAbi } from "./generated.ts";
import { priceAtTick } from "./math.ts";
import type { HookEvent } from "./strategy.ts";

export const poolManagerAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

export const routerAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, bool zeroForOne, PoolKey poolKey, bytes hookData, address receiver, uint256 deadline) payable returns (int256)",
]);

export interface Deployment {
  chainId: number;
  startBlock: number;
  hook: Address;
  poolManager: Address;
  swapRouter: Address;
  faucet: Address;
  meth: Address;
  musdc: Address;
  shares: Address;
  suretyMath: Address;
  deployer: Address;
  careful: Address;
  reckless: Address;
  methIsToken0: boolean;
}

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface Context {
  rpcUrl: string;
  client: PublicClient;
  deployment: Deployment;
  poolKey: PoolKey;
}

/** Connect to `rpcUrl` and load deployments/<chainId>.json, written by DeploySurety.s.sol. */
export async function connect(rpcUrl = process.env.RPC_URL ?? "http://127.0.0.1:8545"): Promise<Context> {
  const chainId = await createPublicClient({ transport: http(rpcUrl) }).getChainId();
  const chain = defineChain({
    id: chainId,
    name: chainId === 31337 ? "Anvil" : chainId === 1301 ? "Unichain Sepolia" : `Chain ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const client = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: chainId === 31337 ? 100 : 1000 });

  const file = new URL(`../../deployments/${chainId}.json`, import.meta.url);
  let deployment: Deployment;
  try {
    deployment = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`No deployments/${chainId}.json. Deploy first (locally: script/local.sh).`);
  }
  if ((await client.getCode({ address: deployment.hook })) === undefined) {
    throw new Error(`No contract at ${deployment.hook}: deployments/${chainId}.json is out of date. Redeploy.`);
  }
  const [currency0, currency1, fee, tickSpacing, hooks] = await client.readContract({
    address: deployment.hook,
    abi: suretyHookAbi,
    functionName: "poolKey",
  });
  return { rpcUrl, client, deployment, poolKey: { currency0, currency1, fee, tickSpacing, hooks } };
}

// ---------------------------------------------------------------- reads

export function hookRead(ctx: Context) {
  return { address: ctx.deployment.hook, abi: suretyHookAbi } as const;
}

/** The pool's current tick, read from the PoolManager's storage the way v4's StateLibrary does. */
export async function spotTick(ctx: Context): Promise<number> {
  const k = ctx.poolKey;
  const poolId = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
    ),
  );
  const POOLS_SLOT = 6n;
  const slot = keccak256(encodePacked(["bytes32", "uint256"], [poolId, POOLS_SLOT]));
  const slot0 = BigInt(
    await ctx.client.readContract({
      address: ctx.deployment.poolManager,
      abi: poolManagerAbi,
      functionName: "extsload",
      args: [slot],
    }),
  );
  // slot0 packs sqrtPriceX96 in the low 160 bits, then the tick as an int24.
  return Number(BigInt.asIntN(24, slot0 >> 160n));
}

/** mUSDC per mETH at the current pool price. */
export async function spotPrice(ctx: Context): Promise<number> {
  return priceAtTick(await spotTick(ctx), ctx.deployment.methIsToken0);
}

export async function chainTime(ctx: Context): Promise<number> {
  return Number((await ctx.client.getBlock()).timestamp);
}

// ---------------------------------------------------------------- events

const BLOCKS_PER_QUERY = 1_000n; // the public Unichain Sepolia RPC refuses log queries over 1,000 blocks
// A public RPC spreads calls over several servers, and one can be a block or two behind the one that reported the
// newest block: it then refuses logs up to that block. On a live chain, read up to a few blocks short of the newest.
// Not on local Anvil, which mines a block only when a transaction arrives.
const HEAD_LAG = 3n;

/** Returns a function that yields the hook events since it was last called, oldest first. */
export function eventCursor(ctx: Context): () => Promise<HookEvent[]> {
  let next = BigInt(ctx.deployment.startBlock);
  return async () => {
    const newest = await ctx.client.getBlockNumber({ cacheTime: 0 });
    const latest = ctx.deployment.chainId === 31337 || newest < HEAD_LAG ? newest : newest - HEAD_LAG;
    const events: HookEvent[] = [];
    while (next <= latest) {
      const to = next + BLOCKS_PER_QUERY - 1n < latest ? next + BLOCKS_PER_QUERY - 1n : latest;
      const logs = await ctx.client.getContractEvents({ ...hookRead(ctx), fromBlock: next, toBlock: to });
      for (const log of logs) {
        if (log.eventName === "EpochSettled") {
          events.push({ name: "EpochSettled" });
        } else if (log.eventName === "CuratorRegistered" || log.eventName === "CuratorFrozen") {
          events.push({ name: log.eventName, curator: log.args.curator! });
        } else if (log.eventName === "RangeSet") {
          const { curator, tickLower, tickUpper } = log.args;
          events.push({ name: "RangeSet", curator: curator!, tickLower: tickLower!, tickUpper: tickUpper! });
        }
      }
      next = to + 1n;
    }
    return events;
  };
}

// ---------------------------------------------------------------- writes

// A swap or settle can end up doing more than its estimate saw: the breaker check or a whole epoch's enforcement
// (about 450k extra) can fall due between the estimate and the block. Unused gas is refunded.
const GAS_HEADROOM = 700_000n;

export interface Call {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

/** Simulate first (so a revert is reported by name and costs nothing), then send and wait for the receipt. */
export async function send(ctx: Context, account: Account, call: Call): Promise<TransactionReceipt> {
  await ctx.client.simulateContract({ ...call, account });
  const gas = await ctx.client.estimateContractGas({ ...call, account });
  const wallet = createWalletClient({ account, chain: ctx.client.chain, transport: http(ctx.rpcUrl) });
  const hash = await wallet.writeContract({ ...call, chain: ctx.client.chain, account, gas: gas + GAS_HEADROOM });
  const receipt = await ctx.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${call.functionName} reverted in transaction ${hash}`);
  return receipt;
}

/** The custom error name behind a failed call, such as "SpotDeviation", if there is one. */
export function revertName(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
}
