// The visitor's wallet: what it holds, what it has queued, and the transactions the panel can send.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { BaseError, ContractFunctionRevertedError, erc20Abi, maxUint256, parseEventLogs, type Address } from "viem";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";

import { faucetAbi, suretyHookAbi, suretySharesAbi } from "../../../bots/src/generated.ts";
import { ANVIL, chain, type Deployment } from "../chain/config";
import { depositorView, type BatchRequest } from "../model/depositor";
import type { PoolData } from "./usePool";

export interface Settlement {
  /** settle() would succeed right now. */
  ready: boolean;
  /** Spot is too far from the 5-minute average for the hook to move capital. */
  blocked: boolean;
  /** What settle() would pay the caller, if the node can simulate it; 0 otherwise. */
  reward: bigint;
}

export function revertName(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
}

function explain(error: unknown): string {
  const name = revertName(error);
  if (name === "SpotDeviation") return "The price moved sharply. Try again once the 5-minute average catches up.";
  if (name === "TooSoon") return "This address already claimed test tokens in the last 24 hours.";
  if (name === "NothingToSettle") return "Someone else settled first.";
  const message = error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : "";
  if (/user rejected|denied/i.test(message)) return "Cancelled in your wallet.";
  return name ? `The contract refused: ${name}.` : message.split("\n")[0] || "Something went wrong.";
}

export function useDepositor(d: Deployment, pool: PoolData, now: number) {
  const { address, isConnected, chainId } = useAccount();
  const client = usePublicClient({ chainId: chain.id })!;
  const { writeContractAsync } = useWriteContract();
  const queries = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hook = { address: d.hook, abi: suretyHookAbi } as const;
  const { snapshot, history } = pool;

  const wallet = useQuery({
    queryKey: ["wallet", d.hook, address, snapshot.blockNumber.toString()],
    enabled: !!address,
    placeholderData: (previous) => previous,
    structuralSharing: false,
    queryFn: async () => {
      const who = address as Address;
      const balance = (token: Address) =>
        client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
      // The batches this wallet has asked something in, and which of them settle() has processed.
      const mine = history.events.filter(
        (e) => (e.name === "Deposited" || e.name === "WithdrawRequested") && String(e.args.user) === who,
      );
      const ids = [...new Set(mine.map((e) => e.args.batchId as bigint))];
      const processed = new Set(history.events.filter((e) => e.name === "BatchProcessed").map((e) => e.args.batchId));
      const [gas, meth, musdc, shares, nextClaimAt, requests] = await Promise.all([
        client.getBalance({ address: who }),
        balance(d.meth),
        balance(d.musdc),
        client.readContract({ address: d.shares, abi: suretySharesAbi, functionName: "balanceOf", args: [who] }),
        client.readContract({ address: d.faucet, abi: faucetAbi, functionName: "nextClaimAt", args: [who] }),
        Promise.all(
          ids.map(async (batchId): Promise<BatchRequest> => {
            const [dep0, dep1, withdrawShares] = await client.readContract({
              ...hook,
              functionName: "requests",
              args: [batchId, who],
            });
            return { batchId, dep0, dep1, withdrawShares, processed: processed.has(batchId) };
          }),
        ),
      ]);
      return { gas, meth, musdc, shares, nextClaimAt: Number(nextClaimAt), requests };
    },
  });

  const view = depositorView({
    connected: isConnected,
    rightNetwork: chainId === chain.id,
    gas: wallet.data?.gas ?? 0n,
    meth: wallet.data?.meth ?? 0n,
    musdc: wallet.data?.musdc ?? 0n,
    shares: wallet.data?.shares ?? 0n,
    nextClaimAt: wallet.data?.nextClaimAt ?? 0,
    requests: wallet.data?.requests ?? [],
    openBatch: snapshot.openBatch,
    epochEnd: snapshot.epochEnd,
    reallocPending: snapshot.reallocPending,
    now,
  });

  const settlement = useQuery({
    queryKey: ["settle", d.hook, snapshot.blockNumber.toString(), view.canSettle],
    enabled: view.canSettle,
    placeholderData: (previous) => previous,
    queryFn: async (): Promise<Settlement> => {
      const account = address ?? ANVIL.keeper;
      try {
        await client.simulateContract({ ...hook, functionName: "settle", account });
      } catch (e) {
        return { ready: false, blocked: revertName(e) === "SpotDeviation", reward: 0n };
      }
      let reward = 0n;
      try {
        const { results } = await client.simulateCalls({
          account,
          calls: [{ to: d.hook, abi: suretyHookAbi, functionName: "settle" }],
        });
        for (const log of parseEventLogs({ abi: suretyHookAbi, logs: results[0]?.logs ?? [] })) {
          if (log.eventName === "SettleRewardPaid") reward = log.args.amount;
        }
      } catch {
        // Not every node can simulate with logs; then no reward is promised.
      }
      return { ready: true, blocked: false, reward };
    },
  });

  async function run(label: string, work: () => Promise<void>) {
    setBusy(label);
    setError(null);
    try {
      await work();
      await queries.invalidateQueries();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(null);
    }
  }

  async function send(call: Parameters<typeof writeContractAsync>[0]) {
    await client.simulateContract({ ...call, account: address } as Parameters<typeof client.simulateContract>[0]);
    const hash = await writeContractAsync({ ...call, chainId: chain.id });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("The transaction reverted.");
  }

  async function approve(token: Address, amountNeeded: bigint) {
    if (amountNeeded === 0n) return;
    const allowance = await client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [address!, d.hook],
    });
    if (allowance >= amountNeeded) return;
    await send({ address: token, abi: erc20Abi, functionName: "approve", args: [d.hook, maxUint256] });
  }

  return {
    address,
    wallet: wallet.data,
    view,
    settlement: view.canSettle ? settlement.data : undefined,
    busy,
    error,
    getTokens: () => run("faucet", () => send({ address: d.faucet, abi: faucetAbi, functionName: "claim" })),
    deposit: (meth: bigint, musdc: bigint) =>
      run("deposit", async () => {
        await approve(d.meth, meth);
        await approve(d.musdc, musdc);
        const [amount0, amount1] = d.methIsToken0 ? [meth, musdc] : [musdc, meth];
        await send({ ...hook, functionName: "deposit", args: [amount0, amount1] });
      }),
    settle: () => run("settle", () => send({ ...hook, functionName: "settle" })),
    claim: (batchId: bigint) => run("claim", () => send({ ...hook, functionName: "claim", args: [batchId] })),
    withdraw: (shares: bigint) => run("withdraw", () => send({ ...hook, functionName: "requestWithdraw", args: [shares] })),
  };
}
