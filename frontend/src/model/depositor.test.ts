import { describe, expect, it } from "vitest";

import { depositorView, type BatchRequest, type DepositorInput } from "./depositor";

const base: DepositorInput = {
  connected: false,
  rightNetwork: false,
  gas: 0n,
  meth: 0n,
  musdc: 0n,
  shares: 0n,
  nextClaimAt: 0,
  requests: [],
  openBatch: 4n,
  epochEnd: 1_800,
  reallocPending: false,
  now: 100,
};

const deposit = (batchId: bigint, processed = false): BatchRequest => ({
  batchId,
  dep0: 1n,
  dep1: 1n,
  withdrawShares: 0n,
  processed,
});

const ready: DepositorInput = { ...base, connected: true, rightNetwork: true, gas: 1n };

describe("the depositor panel", () => {
  it("walks a judge from no wallet to holding shares, one step at a time", () => {
    expect(depositorView(base).step).toBe("connect");
    expect(depositorView({ ...base, connected: true }).step).toBe("network");
    expect(depositorView({ ...base, connected: true, rightNetwork: true }).step).toBe("gas");
    expect(depositorView(ready).step).toBe("tokens");
    expect(depositorView({ ...ready, meth: 1n }).step).toBe("deposit");
    expect(depositorView({ ...ready, requests: [deposit(4n)] }).step).toBe("shares");
    expect(depositorView({ ...ready, shares: 5n }).done.shares).toBe(true);
  });

  it("says when a queued deposit joins: at this epoch's end, or at the next settle once it has passed", () => {
    expect(depositorView({ ...ready, requests: [deposit(4n)] }).joinsAt).toBe(1_800);
    // The epoch has ended but nobody has settled.
    expect(depositorView({ ...ready, requests: [deposit(4n)], now: 1_900 }).joinsAt).toBeNull();
    // The batch was closed when the epoch was scored; the next settle() processes it.
    expect(depositorView({ ...ready, requests: [deposit(3n)] }).joinsAt).toBeNull();
  });

  it("separates queued requests from ones to claim, and ignores claimed ones", () => {
    const claimed: BatchRequest = { batchId: 1n, dep0: 0n, dep1: 0n, withdrawShares: 0n, processed: true };
    const v = depositorView({ ...ready, requests: [claimed, deposit(2n, true), deposit(4n)] });
    expect(v.claimable.map((r) => r.batchId)).toEqual([2n]);
    expect(v.queued.map((r) => r.batchId)).toEqual([4n]);
    expect(v.done.shares).toBe(false);
  });

  it("stays on the claim step while a withdrawal is pending, even with no shares left in the wallet", () => {
    const leaving: BatchRequest = { batchId: 4n, dep0: 0n, dep1: 0n, withdrawShares: 2n, processed: false };
    expect(depositorView({ ...ready, requests: [leaving] }).step).toBe("shares");
    const paid = depositorView({ ...ready, requests: [{ ...leaving, processed: true }] });
    expect(paid.step).toBe("shares");
    expect(paid.claimable).toHaveLength(1);
  });

  it("offers settle() once the epoch ends or capital is waiting to move", () => {
    expect(depositorView(ready).canSettle).toBe(false);
    expect(depositorView({ ...ready, now: 1_800 }).canSettle).toBe(true);
    expect(depositorView({ ...ready, reallocPending: true }).canSettle).toBe(true);
  });

  it("counts down to the next faucet claim", () => {
    expect(depositorView({ ...ready, nextClaimAt: 400 }).faucetWait).toBe(300);
    expect(depositorView({ ...ready, nextClaimAt: 50 }).faucetWait).toBe(0);
  });
});
