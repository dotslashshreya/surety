// The depositor panel's steps, from what the wallet holds and what the pool is doing. Pure, so it is unit-tested.

export type Step = "connect" | "network" | "gas" | "tokens" | "deposit" | "shares";

export const STEPS: { id: Step; title: string }[] = [
  { id: "connect", title: "Connect a wallet" },
  { id: "network", title: "Switch network" },
  { id: "gas", title: "Get a little test ETH for gas" },
  { id: "tokens", title: "Get test tokens" },
  { id: "deposit", title: "Deposit" },
  { id: "shares", title: "Claim your shares" },
];

/** What this wallet has queued in one batch, and whether settle() has processed it. */
export interface BatchRequest {
  batchId: bigint;
  dep0: bigint;
  dep1: bigint;
  withdrawShares: bigint;
  processed: boolean;
}

export interface DepositorInput {
  connected: boolean;
  rightNetwork: boolean;
  gas: bigint;
  meth: bigint;
  musdc: bigint;
  shares: bigint;
  nextClaimAt: number;
  requests: BatchRequest[];
  openBatch: bigint;
  epochEnd: number;
  reallocPending: boolean;
  now: number;
}

export interface DepositorView {
  step: Step; // the first step not done yet
  done: Record<Step, boolean>;
  faucetWait: number; // seconds until the faucet can be used again
  queued: BatchRequest[];
  claimable: BatchRequest[];
  /** When the queued request is expected to join; null means as soon as someone settles. */
  joinsAt: number | null;
  canSettle: boolean; // an epoch has ended and settle() has work to do
}

const asksSomething = (r: BatchRequest) => r.dep0 > 0n || r.dep1 > 0n || r.withdrawShares > 0n;

export function depositorView(i: DepositorInput): DepositorView {
  const requests = i.requests.filter(asksSomething);
  const queued = requests.filter((r) => !r.processed);
  const claimable = requests.filter((r) => r.processed);

  const done: Record<Step, boolean> = {
    connect: i.connected,
    network: i.connected && i.rightNetwork,
    gas: i.gas > 0n,
    tokens: i.meth + i.musdc + i.shares > 0n || requests.length > 0,
    // A queued or unclaimed request, deposit or withdrawal, keeps the panel on the last step.
    deposit: requests.length > 0 || i.shares > 0n,
    shares: i.shares > 0n && requests.length === 0,
  };
  // Steps are taken in order: nothing counts until the ones before it are done.
  const step = STEPS.find((s) => !done[s.id])?.id ?? "shares";

  // A request in the open batch is processed by the settlement after this epoch ends. One in an already closed
  // batch (the epoch rolled over before settle() ran) is processed by the next settle().
  const waiting = queued.find((r) => r.batchId === i.openBatch);
  const joinsAt = waiting && i.now < i.epochEnd && queued.every((r) => r.batchId === i.openBatch) ? i.epochEnd : null;

  return {
    step,
    done,
    faucetWait: Math.max(0, i.nextClaimAt - i.now),
    queued,
    claimable,
    joinsAt,
    canSettle: i.now >= i.epochEnd || i.reallocPending,
  };
}
