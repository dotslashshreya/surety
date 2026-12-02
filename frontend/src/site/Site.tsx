// The chrome both pages share: the nav and the footer, so the landing page and the vault read as one product.
import type { ReactNode } from "react";

import { MARK, Rosette } from "../Rosette";

export const REPO = "https://github.com/dotslashshreya/surety";
export const EXPLORER = "https://sepolia.uniscan.xyz";

// Recorded on Unichain Sepolia (epoch 4). The README's "Verify in 30 seconds" prints them from the chain.
export const HOOK = "0x2B0a19C35009a68D7fC47F4F9640775A89516AE0";
export const FREEZE_TX = "0x20910687f6ca2e3304f8467ef57ae2229dd6409bbbab94168f80062bb74ea49b";
export const SLASH_TX = "0x61d4501bf40d342842ee2262e1d671ace42d15f789cf0921905e555f58b1ea95";

/** The top bar. `action` sits at the right: the landing page's call to action, or the vault's network. */
export function SiteNav({ action }: { action: ReactNode }) {
  return (
    <header className="nav">
      <a className="brandmark" href="/" aria-label="Surety, home">
        <Rosette size={30} rings={MARK} />
        <span>Surety</span>
      </a>
      <nav aria-label="Site">
        <a href="/#how">How it works</a>
        <a href="/#evidence">Evidence</a>
        <a href={REPO}>Code</a>
      </nav>
      {action}
    </header>
  );
}

/** A small pill with a lit dot: what is live, and where. */
export function LivePill({ children }: { children: ReactNode }) {
  return (
    <p className="live">
      <span className="live-dot" aria-hidden="true" />
      {children}
    </p>
  );
}

export function SiteFooter() {
  return (
    <footer className="foot">
      <div className="foot-brand">
        <p className="brandmark">
          <Rosette size={24} rings={MARK} />
          <span>Surety</span>
        </p>
        <p>The first LP manager who pays you back when they lose.</p>
        <p>A Uniswap v4 hook, built for the Uniswap Hook Incubator (UHI11).</p>
      </div>
      <nav aria-label="Product">
        <p className="foot-head">Product</p>
        <a href="/app">The vault</a>
        <a href="/#how">How it works</a>
        <a href="/#evidence">Evidence</a>
      </nav>
      <nav aria-label="Code">
        <p className="foot-head">Code</p>
        <a href={REPO}>GitHub</a>
        <a href={`${REPO}#tests`}>Tests</a>
        <a href={`${REPO}/blob/main/audit/README.md`}>Static analysis</a>
        <a href={`${REPO}#gas`}>Gas table</a>
      </nav>
      <nav aria-label="On-chain">
        <p className="foot-head">On-chain</p>
        <a href={`${EXPLORER}/address/${HOOK}`}>The hook</a>
        <a href={`${EXPLORER}/tx/${FREEZE_TX}`}>The epoch 4 freeze</a>
        <a href={`${EXPLORER}/tx/${SLASH_TX}`}>The epoch 4 slash</a>
      </nav>
    </footer>
  );
}
