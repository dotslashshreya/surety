import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useState } from "react";
import { formatEther, parseEther } from "viem";
import { useConnect, useDisconnect, useSwitchChain } from "wagmi";

import { chain, isLocal, type Deployment } from "../chain/config";
import { useDepositor } from "../hooks/useDepositor";
import type { PoolData } from "../hooks/usePool";
import { STEPS } from "../model/depositor";
import { amount, clock, countdown, usd } from "../model/format";
import type { PoolView } from "../model/view";

const FAUCETS = [
  { name: "Superchain Faucet", href: "https://console.optimism.io/faucet" },
  { name: "thirdweb faucet", href: "https://thirdweb.com/unichain-sepolia-testnet" },
];

type Depositor = ReturnType<typeof useDepositor>;

interface Props {
  deployment: Deployment;
  pool: PoolData;
  view: PoolView;
  now: number;
}

const tokens = (wei: bigint) => amount(Number(formatEther(wei)));

/** Typed text to wei, or null if it isn't a non-negative amount. */
function parseAmount(text: string): bigint | null {
  if (text.trim() === "") return 0n;
  if (!/^\d*\.?\d{0,18}$/.test(text.trim()) || text.trim() === ".") return null;
  return parseEther(text.trim());
}

export function DepositPanel({ deployment, pool, view, now }: Props) {
  const me = useDepositor(deployment, pool, now);
  const { step, done } = me.view;

  return (
    <aside className="deposit" aria-labelledby="deposit-title">
      <h2 id="deposit-title">Your deposit</h2>
      <p className="muted">Try the vault with test tokens. Deposits join when the current epoch is settled.</p>
      {me.address && <Account address={me.address} />}

      <ol className="steps">
        {STEPS.map((s, i) => {
          const state = done[s.id] && s.id !== step ? "done" : s.id === step ? "active" : "todo";
          const title = s.id === "network" ? `Switch to ${chain.name}` : s.title;
          return (
            <li key={s.id} className={`step step--${state}`} aria-current={state === "active" ? "step" : undefined}>
              <p className="step-title">
                <span className="step-num" aria-hidden="true">
                  {state === "done" ? "✓" : i + 1}
                </span>
                {title}
              </p>
              {state === "active" && s.id === "connect" && <Connect />}
              {state === "active" && s.id === "network" && <SwitchNetwork />}
              {state === "active" && s.id === "gas" && <NeedGas />}
              {state === "active" && s.id === "tokens" && <GetTokens me={me} />}
              {s.id === "deposit" && (state === "active" || (done.tokens && step === "shares")) && (
                <DepositForm me={me} />
              )}
              {s.id === "shares" && (done.deposit || me.view.queued.length > 0 || me.view.claimable.length > 0) && (
                <Holdings me={me} deployment={deployment} view={view} now={now} />
              )}
            </li>
          );
        })}
      </ol>

      {me.view.canSettle && step !== "connect" && step !== "network" && step !== "gas" && <Settle me={me} view={view} />}
      {me.error && (
        <p className="form-error" role="alert">
          {me.error}
        </p>
      )}
      {done.tokens && me.view.faucetWait > 0 && (
        <p className="muted small">Next test tokens in {countdown(me.view.faucetWait)}.</p>
      )}
      {done.tokens && me.view.faucetWait === 0 && step !== "tokens" && (
        <button type="button" className="link" disabled={!!me.busy} onClick={me.getTokens}>
          Get more test tokens
        </button>
      )}
    </aside>
  );
}

function Account({ address }: { address: string }) {
  const { disconnect } = useDisconnect();
  return (
    <p className="small muted">
      {address.slice(0, 6)}…{address.slice(-4)}{" "}
      <button type="button" className="link" onClick={() => disconnect()}>
        Disconnect
      </button>
    </p>
  );
}

function Connect() {
  const { connect, connectors } = useConnect();
  const test = connectors.find((c) => c.type === "mock");
  return (
    <div className="step-body">
      <ConnectButton.Custom>
        {({ openConnectModal }) => (
          <button type="button" className="btn btn--primary" onClick={openConnectModal}>
            Connect wallet
          </button>
        )}
      </ConnectButton.Custom>
      {isLocal && test && (
        <button type="button" className="btn" onClick={() => connect({ connector: test })}>
          Use a local test account
        </button>
      )}
    </div>
  );
}

function SwitchNetwork() {
  const { switchChain, isPending, error } = useSwitchChain();
  return (
    <div className="step-body">
      <button type="button" className="btn btn--primary" disabled={isPending} onClick={() => switchChain({ chainId: chain.id })}>
        Switch to {chain.name}
      </button>
      {error && <p className="form-error">Your wallet didn't switch. Change the network inside the wallet.</p>}
    </div>
  );
}

function NeedGas() {
  return (
    <div className="step-body">
      <p>You need a little test ETH to pay for transactions. These faucets work with a new wallet:</p>
      <ul className="links">
        {FAUCETS.map((f) => (
          <li key={f.name}>
            <a href={f.href} target="_blank" rel="noreferrer">
              {f.name}
            </a>
          </li>
        ))}
      </ul>
      <p className="muted">This page checks your balance every few seconds and moves on when it arrives.</p>
    </div>
  );
}

function GetTokens({ me }: { me: Depositor }) {
  return (
    <div className="step-body">
      <p>1 mETH and 3,000 mUSDC, once a day per address.</p>
      <button type="button" className="btn btn--primary" disabled={!!me.busy || me.view.faucetWait > 0} onClick={me.getTokens}>
        {me.busy === "faucet" ? "Getting tokens…" : "Get test tokens"}
      </button>
    </div>
  );
}

function DepositForm({ me }: { me: Depositor }) {
  const [meth, setMeth] = useState("");
  const [musdc, setMusdc] = useState("");
  const have = { meth: me.wallet?.meth ?? 0n, musdc: me.wallet?.musdc ?? 0n };
  const m = parseAmount(meth);
  const u = parseAmount(musdc);
  const problem =
    m === null || u === null
      ? "Enter amounts as numbers."
      : m > have.meth
        ? "You don't have that much mETH."
        : u > have.musdc
          ? "You don't have that much mUSDC."
          : null;
  const empty = !m && !u;
  if (have.meth + have.musdc === 0n) return null;

  return (
    <form
      className="step-body deposit-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem || empty) return;
        void me.deposit(m!, u!).then(() => {
          setMeth("");
          setMusdc("");
        });
      }}
    >
      <label>
        <span>mETH</span>
        <input inputMode="decimal" aria-label="mETH amount" value={meth} placeholder="0" onChange={(e) => setMeth(e.target.value)} />
        <button type="button" className="link" onClick={() => setMeth(formatEther(have.meth))}>
          Max {tokens(have.meth)}
        </button>
      </label>
      <label>
        <span>mUSDC</span>
        <input inputMode="decimal" aria-label="mUSDC amount" value={musdc} placeholder="0" onChange={(e) => setMusdc(e.target.value)} />
        <button type="button" className="link" onClick={() => setMusdc(formatEther(have.musdc))}>
          Max {tokens(have.musdc)}
        </button>
      </label>
      {problem && <p className="form-error">{problem}</p>}
      <button type="submit" className="btn btn--primary" disabled={!!problem || empty || !!me.busy}>
        {me.busy === "deposit" ? "Depositing…" : "Deposit"}
      </button>
    </form>
  );
}

function Holdings({ me, deployment, view, now }: { me: Depositor; deployment: Deployment; view: PoolView; now: number }) {
  const { queued, claimable, joinsAt } = me.view;
  const shares = me.wallet?.shares ?? 0n;
  const sum = (pick: (r: (typeof queued)[number]) => bigint) => queued.reduce((total, r) => total + pick(r), 0n);
  const dep0 = sum((r) => r.dep0);
  const dep1 = sum((r) => r.dep1);
  const [meth, musdc] = deployment.methIsToken0 ? [dep0, dep1] : [dep1, dep0];
  const leaving = sum((r) => r.withdrawShares);
  const worth = Number(formatEther(shares)) * view.sharePriceUsd;

  return (
    <div className="step-body">
      {meth + musdc > 0n && (
        <p>
          {tokens(meth)} mETH and {tokens(musdc)} mUSDC queued.{" "}
          {joinsAt !== null ? (
            <>
              Your deposit joins at {clock(joinsAt)} <span className="muted">(in {countdown(joinsAt - now)})</span>.
            </>
          ) : (
            <>It joins as soon as the epoch is settled.</>
          )}
        </p>
      )}
      {leaving > 0n && <p>{tokens(leaving)} shares queued to withdraw.</p>}

      {claimable.map((r) => (
        <button
          key={r.batchId.toString()}
          type="button"
          className="btn btn--primary"
          disabled={!!me.busy}
          onClick={() => me.claim(r.batchId)}
        >
          {me.busy === "claim" ? "Claiming…" : r.withdrawShares > 0n ? "Claim your withdrawal" : "Claim your shares"}
        </button>
      ))}

      {shares > 0n && (
        <>
          <p>
            You hold {tokens(shares)} shares, worth {usd(worth)}.
          </p>
          {leaving === 0n && (
            <button type="button" className="btn" disabled={!!me.busy} onClick={() => me.withdraw(shares)}>
              {me.busy === "withdraw" ? "Requesting…" : "Withdraw all"}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function Settle({ me, view }: { me: Depositor; view: PoolView }) {
  const s = me.settlement;
  if (!s) return null;
  if (s.blocked) {
    return (
      <p className="notice">The price moved sharply. Settling opens once the 5-minute average catches up with it.</p>
    );
  }
  if (!s.ready) return null;
  const reward = Number(formatEther(s.reward)) * view.token1Usd;
  return (
    <button type="button" className="btn btn--primary settle" disabled={!!me.busy} onClick={me.settle}>
      {me.busy === "settle" ? "Settling…" : `Settle epoch${reward >= 0.01 ? ` and earn ${usd(reward)}` : ""}`}
    </button>
  );
}
