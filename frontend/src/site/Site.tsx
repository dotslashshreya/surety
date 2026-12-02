// The chrome both pages share: the nav and the footer, so the landing page and the vault read as one product.
import type { ReactNode } from "react";

import { MARK, Rosette } from "../Rosette";

export const REPO = "https://github.com/dotslashshreya/surety";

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
      <p className="brandmark">
        <Rosette size={22} rings={MARK} />
        <span>Surety</span>
      </p>
      <p className="foot-note">A Uniswap v4 hook, built for the Uniswap Hook Incubator (UHI11).</p>
      <nav aria-label="Links">
        <a href="/app">Vault</a>
        <a href={REPO}>GitHub</a>
        <a href={`${REPO}/blob/main/audit/README.md`}>Static analysis</a>
        <a href={`${REPO}#gas`}>Gas</a>
      </nav>
    </footer>
  );
}
