// Local chain only: the video's beats. Real swaps and settlements, with Anvil's clock moved forward between them.
// Anvil holds its accounts' keys and signs for them; this page never does.
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { createTestClient, createWalletClient, erc20Abi, http, maxUint256, parseAbi, type Address } from "viem";
import { usePublicClient } from "wagmi";

import { faucetAbi, suretyHookAbi } from "../../../bots/src/generated.ts";
import { priceAtTick, token1ToUsd, usdToWei } from "../../../bots/src/math.ts";
import { nextShockChunk, shockReached } from "../../../bots/src/strategy.ts";
import { ANVIL, chain, rpcUrl, type Deployment } from "../chain/config";
import { readPool } from "../chain/reader";
import { revertName } from "./useDepositor";

const routerAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, bool zeroForOne, PoolKey poolKey, bytes hookData, address receiver, uint256 deadline) payable returns (int256)",
]);
const SHOCK = -15; // percent
// A swap can be the one that runs the breaker or ends an epoch, which its gas estimate may not have seen.
const GAS_HEADROOM = 700_000n;

export interface DemoControls {
  busy: string | null;
  message: string | null;
  shock: () => void;
  endEpoch: () => void;
  quietEpoch: () => void;
  reset: () => void;
}

export function useDemo(d: Deployment): DemoControls {
  const client = usePublicClient({ chainId: chain.id })!;
  const queries = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const transport = http(rpcUrl);
  const anvil = createTestClient({ mode: "anvil", chain, transport });
  const signer = createWalletClient({ chain, transport });
  const hook = { address: d.hook, abi: suretyHookAbi } as const;

  async function send(from: Address, call: Parameters<typeof client.estimateContractGas>[0]) {
    const gas = (await client.estimateContractGas({ ...call, account: from })) + GAS_HEADROOM;
    const hash = await signer.writeContract({ ...call, account: from, chain, gas } as Parameters<typeof signer.writeContract>[0]);
    const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 100 });
    if (receipt.status !== "success") throw new Error(`${call.functionName} reverted.`);
  }

  async function warp(seconds: number) {
    await anvil.increaseTime({ seconds });
    await anvil.mine({ blocks: 1 });
  }

  async function spotPrice() {
    const s = await readPool(client, d);
    return priceAtTick(s.spotTick, d.methIsToken0);
  }

  async function swap(buyMeth: boolean, dollars: number, price: number) {
    const tokenIn = buyMeth ? d.musdc : d.meth;
    const amountIn = usdToWei(dollars, !buyMeth, price);
    const who = ANVIL.deployer;
    const token = { address: tokenIn, abi: erc20Abi } as const;
    if ((await client.readContract({ ...token, functionName: "balanceOf", args: [who] })) < amountIn) {
      const mint = amountIn * 20n;
      await send(who, {
        address: d.faucet,
        abi: faucetAbi,
        functionName: "ownerMint",
        args: [who, buyMeth ? 0n : mint, buyMeth ? mint : 0n],
      });
    }
    if ((await client.readContract({ ...token, functionName: "allowance", args: [who, d.swapRouter] })) < amountIn) {
      await send(who, { ...token, functionName: "approve", args: [d.swapRouter, maxUint256] });
    }
    const [currency0, currency1, fee, tickSpacing, hooks] = await client.readContract({ ...hook, functionName: "poolKey" });
    const block = await client.getBlock();
    await send(who, {
      address: d.swapRouter,
      abi: routerAbi,
      functionName: "swapExactTokensForTokens",
      args: [
        amountIn,
        0n, // local demo money on a local chain; the bots set real limits
        tokenIn.toLowerCase() === currency0.toLowerCase(),
        { currency0, currency1, fee, tickSpacing, hooks },
        "0x",
        who,
        block.timestamp + 3600n,
      ],
    });
  }

  /** Small swaps both ways while time passes, so the price holds and the 5-minute average catches up to it. */
  async function hold(minutes: number, label: string) {
    for (let i = 0; i < minutes; i++) {
      setMessage(`${label}: minute ${i + 1} of ${minutes}`);
      await warp(60);
      await swap(i % 2 === 0, 15, await spotPrice());
    }
  }

  async function settleNow() {
    const [, endsAt] = await client.readContract({ ...hook, functionName: "epochInfo" });
    const now = (await client.getBlock()).timestamp;
    // Past the end of the epoch; the price has held throughout, so spot and the average agree and settle() works.
    if (now < endsAt) await warp(Number(endsAt - now) + 1);
    try {
      await send(ANVIL.keeper, { ...hook, functionName: "settle" });
    } catch (error) {
      if (revertName(error) !== "SpotDeviation") throw error;
      await hold(6, "Waiting for the average to catch up");
      await send(ANVIL.keeper, { ...hook, functionName: "settle" });
    }
  }

  function run(name: string, done: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(name);
    setMessage(null);
    work()
      .then(() => setMessage(done))
      .catch((e) => setMessage(e instanceof Error ? e.message.split("\n")[0] : "The demo step failed."))
      .finally(() => {
        setBusy(null);
        void queries.invalidateQueries();
      });
  }

  return {
    busy,
    message,

    shock: () =>
      run("shock", "The price held. Watch the gauges and the log.", async () => {
        const start = await spotPrice();
        const target = start * (1 + SHOCK / 100);
        const vault = await client.readContract({ ...hook, functionName: "totalValue" });
        const vaultUsd = token1ToUsd(vault, d.methIsToken0, start);
        setMessage("Selling mETH into the pool");
        await warp(30);
        let chunk = vaultUsd * 0.02;
        let price = start;
        for (let i = 0; i < 60 && !shockReached(price, target, true); i++) {
          await swap(false, chunk, price);
          const after = await spotPrice();
          chunk = nextShockChunk(chunk, price, after, target, vaultUsd * 0.04);
          price = after;
        }
        await queries.invalidateQueries();
        await hold(8, "Holding the new price");
      }),

    endEpoch: () => run("endEpoch", "The epoch is settled.", settleNow),

    quietEpoch: () =>
      run("quiet", "A quiet epoch passed and settled.", async () => {
        await hold(5, "Ordinary trading");
        await settleNow();
      }),

    reset: () =>
      run("reset", "Back to the start of the demo.", async () => {
        const key = `surety-demo:${d.deployedAt}`;
        const id = (window.sessionStorage.getItem(key) ?? d.snapshot) as `0x${string}` | null;
        if (!id) throw new Error("Rerun script/local.sh to record a starting point.");
        await anvil.revert({ id });
        // A snapshot can only be used once, so take the next one straight away.
        window.sessionStorage.setItem(key, await anvil.snapshot());
        window.location.reload();
      }),
  };
}
