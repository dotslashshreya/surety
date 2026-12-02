// The landing page: what Surety is, for depositors, curators and judges, with every figure checkable on-chain.
import { useEffect, useState } from "react";

import { MARK, Rosette, type Ring } from "../Rosette";
import "./landing.css";

const REPO = "https://github.com/dotslashshreya/surety";
const EXPLORER = "https://sepolia.uniscan.xyz";

// Recorded on Unichain Sepolia (epoch 4). The README's "Verify in 30 seconds" prints them from the chain.
const HOOK = "0x2B0a19C35009a68D7fC47F4F9640775A89516AE0";
const RECKLESS = "0x7D79F06b49acC46F45937b8bBc8ac9737d6b1F54";
const FREEZE_TX = "0x20910687f6ca2e3304f8467ef57ae2229dd6409bbbab94168f80062bb74ea49b";
const FREEZE_BLOCK = 69_293_930;
const SLASH_TX = "0x61d4501bf40d342842ee2262e1d671ace42d15f789cf0921905e555f58b1ea95";
const SLASH_BLOCK = 69_294_124;
const REWARD_TX = "0x39943154b2f17a6e5aa3805b683e698a716f9548a0bf5aa0a85977bf22f09f54";
const RECKLESS_BOND = 270_000;
const RECKLESS_SLASH = 76_195.16;
const CAREFUL_SLASH = 3_402.78;
const REPAID = Math.round(CAREFUL_SLASH + RECKLESS_SLASH);

// Rosettes, fixed so each is drawn once: the certificate's seal, and the large one turning behind the hero.
const SEAL: Ring[] = [
  { radius: 0.68, swing: 0.36, waves: 12, lines: 9 },
  { radius: 0.36, swing: 0.34, waves: 7, lines: 6 },
];
const HALO: Ring[] = [
  { radius: 0.82, swing: 0.16, waves: 28, lines: 10 },
  { radius: 0.6, swing: 0.26, waves: 18, lines: 9 },
  { radius: 0.34, swing: 0.3, waves: 10, lines: 7 },
];

const amount = (x: number) => x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = (x: number) => x.toLocaleString("en-US");
const short = (hex: string) => `${hex.slice(0, 6)}…${hex.slice(-4)}`;

export default function Landing() {
  useEffect(() => {
    document.title = "Surety: the first LP manager who pays you back when they lose";
  }, []);
  return (
    <div className="site">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <div className="wrap">
        <Nav />
      </div>
      <main id="main">
        <div className="wrap">
          <Hero />
        </div>
        <Ticker />
        <div className="wrap">
          <Stats />
          <Problem />
          <Steps />
          <Compare />
          <Audiences />
          <Evidence />
          <Faq />
          <Closing />
        </div>
      </main>
      <div className="wrap">
        <Footer />
      </div>
    </div>
  );
}

function Nav() {
  return (
    <header className="nav">
      <a className="brandmark" href="/" aria-label="Surety, home">
        <Rosette size={30} rings={MARK} />
        <span>Surety</span>
      </a>
      <nav aria-label="Sections">
        <a href="#how">How it works</a>
        <a href="#evidence">Evidence</a>
        <a href={REPO}>Code</a>
      </nav>
      <a className="button button--small" href="/app">
        Open the vault
      </a>
    </header>
  );
}

function Hero() {
  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <p className="live">
          <span className="live-dot" aria-hidden="true" />
          Live on Unichain Sepolia, built for the Uniswap Hook Incubator
        </p>
        <h1 id="hero-title">The first LP manager who pays you back when they lose.</h1>
        <p className="hero-sub">
          LP managers get paid whether they make you money or not. Surety changes the deal. Every manager puts up a bond
          before touching your liquidity, and if they fall behind a plain full-range position, their bond covers the
          gap. No keepers, no trust: the Uniswap v4 hook keeps score as the pool trades.
        </p>
        <div className="actions">
          <a className="button" href="/app">
            Open the live vault
          </a>
          <a className="textlink" href={`${EXPLORER}/tx/${SLASH_TX}`}>
            See a real slash on-chain
          </a>
        </div>
      </div>
      <div className="hero-art">
        <Rosette className="halo" size={720} rings={HALO} />
        <BondCertificate />
      </div>
    </section>
  );
}

/** The reckless curator's bond, drawn down by its epoch 4 slash. */
function BondCertificate() {
  const left = RECKLESS_BOND - RECKLESS_SLASH;
  const shown = useCountDown(RECKLESS_BOND, left, 1800);
  const fill = shown / RECKLESS_BOND;
  return (
    <figure className="bond" aria-labelledby="bond-name">
      <Rosette className="bond-rosette" size={240} rings={SEAL} />
      <p className="bond-kind">Curator bond</p>
      <p className="bond-name" id="bond-name">
        Reckless
      </p>
      <p className="bond-strategy">Narrow range around the price, never rebalanced</p>
      <dl className="bond-lines">
        <div>
          <dt>Posted</dt>
          <dd>
            {amount(RECKLESS_BOND)} <span>mUSDC</span>
          </dd>
        </div>
        <div className="bond-paid">
          <dt>Paid to depositors in epoch 4</dt>
          <dd>
            −{amount(RECKLESS_SLASH)} <span>mUSDC</span>
          </dd>
        </div>
      </dl>
      <div className="bond-meter" role="img" aria-label={`${Math.round((left / RECKLESS_BOND) * 100)}% of the bond left`}>
        <span className="bond-fill" style={{ width: `${fill * 100}%` }} />
        <span className="bond-cut" style={{ width: `${(1 - fill) * 100}%` }} />
      </div>
      <p className="bond-left">
        <span>Left after epoch 4</span>
        <strong>
          {amount(shown)} <span>mUSDC</span>
        </strong>
      </p>
      <figcaption>
        Recorded on Unichain Sepolia in block {whole(SLASH_BLOCK)}.{" "}
        <a href={`${EXPLORER}/tx/${SLASH_TX}`}>View the transaction</a>
      </figcaption>
    </figure>
  );
}

const TICKER = [
  "157 Foundry tests passing",
  "11 invariants held over 128,000 random calls",
  "98% branch coverage",
  "Slither: 70 findings, every one explained",
  `$${whole(REPAID)} repaid from bonds on testnet`,
  "Breaker trips at 5% behind",
  "No keeper: scoring runs inside the swap",
  "161,771 gas per swap",
  "Live on Unichain Sepolia",
  "Built on Uniswap v4",
];

/** The stats, rolling. A second copy follows the first so the loop is seamless; screen readers hear it once. */
function Ticker() {
  const row = (copy: boolean) => (
    <ul className="ticker-row" aria-hidden={copy || undefined}>
      {TICKER.map((t) => (
        <li key={t}>
          <Rosette size={14} rings={MARK} />
          {t}
        </li>
      ))}
    </ul>
  );
  return (
    <div className="ticker" role="region" aria-label="Surety in numbers">
      <div className="ticker-track">
        {row(false)}
        {row(true)}
      </div>
    </div>
  );
}

function Stats() {
  const stats = [
    { n: "157", text: "Foundry tests passing, fuzz and invariant runs included" },
    { n: "128,000", text: "random actions every invariant run survives" },
    { n: `$${whole(REPAID)}`, text: "paid back from curator bonds on testnet" },
    { n: "0", text: "keepers needed: the swap does the scoring" },
  ];
  return (
    <section className="stats" aria-label="Key figures">
      {stats.map((s) => (
        <p key={s.n}>
          <strong>{s.n}</strong>
          {s.text}
        </p>
      ))}
    </section>
  );
}

function Problem() {
  return (
    <section className="band problem" aria-labelledby="problem-title">
      <h2 id="problem-title">Your LP manager gets paid either way.</h2>
      <div className="prose">
        <p>
          Hand your liquidity to a managed vault and you pay for the management whether it works or not. When the range
          goes stale and the price runs past it, the fees dry up and the loss is all yours. In most vaults, the manager
          risks nothing.
        </p>
        <p>
          Surety puts the manager's money in front of yours. No bond, no liquidity to manage. Fall behind, and the bond
          pays.
        </p>
      </div>
    </section>
  );
}

interface Step {
  title: string;
  text: string;
  event?: { name: string; args: [string, string][]; where: string; href?: string };
}

const STEPS: Step[] = [
  {
    title: "A curator posts a bond",
    text: "Anyone can curate: a person, a script or an AI agent. The bond caps how much capital it can manage, and it can move its range but never swap your tokens.",
    event: {
      name: "CuratorRegistered",
      args: [
        ["curator", short(RECKLESS)],
        ["bond", "270,000.00 mUSDC"],
      ],
      where: "The reckless curator, on Unichain Sepolia",
    },
  },
  {
    title: "Its slice gets a benchmark",
    text: "The hook tracks what the same capital would hold as a passive full-range position, built from the pool's own fee growth. That's the bar a curator has to clear.",
  },
  {
    title: "Fall 5% behind and the breaker trips",
    text: "As the pool trades, the hook checks each slice against its benchmark. A slice 5% behind is pulled out of the pool until the epoch ends. It's a freeze, not a fine, so nobody can push the price for a block to get a rival slashed.",
    event: {
      name: "CuratorFrozen",
      args: [
        ["epochId", "4"],
        ["curator", short(RECKLESS)],
      ],
      where: `Block ${whole(FREEZE_BLOCK)}`,
      href: `${EXPLORER}/tx/${FREEZE_TX}`,
    },
  },
  {
    title: "At the epoch's end, the bond pays",
    text: "Each slice is scored at the epoch's average price. The shortfall comes out of the bond and goes to depositors. A curator that beats its benchmark earns 20% of the gain, and a quarter of the weakest curator's capital moves to the strongest.",
    event: {
      name: "CuratorSlashed",
      args: [
        ["epochId", "4"],
        ["curator", short(RECKLESS)],
        ["amount", `${amount(RECKLESS_SLASH)} mUSDC`],
      ],
      where: `Block ${whole(SLASH_BLOCK)}`,
      href: `${EXPLORER}/tx/${SLASH_TX}`,
    },
  },
];

function Steps() {
  return (
    <section className="band" id="how" aria-labelledby="how-title">
      <h2 id="how-title">How it works</h2>
      <ol className="steps">
        {STEPS.map((s, i) => (
          <li key={s.title} className={`step step--${i + 1}`}>
            <span className="step-number" aria-hidden="true">
              {i + 1}
            </span>
            <div className="step-copy">
              <h3>{s.title}</h3>
              <p>{s.text}</p>
            </div>
            {s.event && <EventPanel {...s.event} />}
          </li>
        ))}
      </ol>
      <p className="aside">
        Scoring runs inside the first swap after an epoch ends, so there's no keeper to trust or pay. Anyone can call
        settle to move capital between curators, and is paid for it from slashed bonds.
      </p>
    </section>
  );
}

/** A real event the hook emitted on testnet, laid out the way a block explorer decodes it. */
function EventPanel({ name, args, where, href }: NonNullable<Step["event"]>) {
  return (
    <figure className="event">
      <pre>
        <code>
          <span className="event-name">event {name}</span>(
          {args.map(([k, v], i) => (
            <span key={k}>
              {"\n  "}
              <span className="event-key">{k}</span>: {v}
              {i < args.length - 1 ? "," : ""}
            </span>
          ))}
          {"\n"})
        </code>
      </pre>
      <figcaption>{href ? <a href={href}>{where}</a> : where}</figcaption>
    </figure>
  );
}

const ROWS = [
  ["When the manager underperforms", "Depositors take the whole loss.", "The shortfall is paid from the manager's bond, up to its size."],
  ["How the manager is paid", "A cut of the fees, win or lose.", "20% of the gain, only when it beats a passive full-range position."],
  ["A position that's going wrong", "Stays in the pool until the manager acts.", "Is pulled out once it falls 5% behind."],
  ["Who checks the manager", "Depositors, after the fact.", "The hook, on-chain, while the pool trades."],
];

function Compare() {
  return (
    <section className="band" aria-labelledby="compare-title">
      <h2 id="compare-title">What changes for depositors</h2>
      <table className="compare">
        <thead>
          <tr>
            <td />
            <th scope="col">A typical managed vault</th>
            <th scope="col" className="ours">
              Surety
            </th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map(([label, theirs, ours]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td data-label="A typical managed vault">{theirs}</td>
              <td data-label="Surety" className="ours">
                {ours}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Audiences() {
  return (
    <section className="band audiences" aria-labelledby="who-title">
      <h2 id="who-title">Who it's for</h2>
      <div className="trio">
        <div>
          <h3>Depositors</h3>
          <p>Deposit once. Curators compete for your liquidity, and the one that falls behind pays you back from its bond.</p>
        </div>
        <div>
          <h3>Curators</h3>
          <p>
            A person, a script or an AI agent. The bond is what lets depositors trust a curator they have never met, and
            beating the benchmark is how it earns.
          </p>
        </div>
        <div>
          <h3>The pool</h3>
          <p>A full-range anchor is never frozen, so the pool keeps its liquidity while curators are put to the test.</p>
        </div>
      </div>
    </section>
  );
}

function Evidence() {
  const rows: { label: string; text: string; href: string; link: string }[] = [
    { label: "The hook", text: `Live on Unichain Sepolia at ${short(HOOK)}.`, href: `${EXPLORER}/address/${HOOK}`, link: "View the contract" },
    { label: "A freeze", text: "Epoch 4: the reckless curator fell behind and its liquidity was pulled from the pool.", href: `${EXPLORER}/tx/${FREEZE_TX}`, link: "View the transaction" },
    { label: "A slash", text: `Epoch 4: careful paid ${amount(CAREFUL_SLASH)} and reckless ${amount(RECKLESS_SLASH)} mUSDC to depositors, in one transaction.`, href: `${EXPLORER}/tx/${SLASH_TX}`, link: "View the transaction" },
    { label: "A settle reward", text: "Whoever settled the epoch was paid 500 mUSDC from the slashed bonds.", href: `${EXPLORER}/tx/${REWARD_TX}`, link: "View the transaction" },
    { label: "Tests", text: "157 Foundry tests: unit, fuzz, attack and 11 invariants over 128,000 random actions. 98% branch coverage.", href: `${REPO}#tests`, link: "Read the test list" },
    { label: "Static analysis", text: "Slither reports 70 findings, and every one is explained.", href: `${REPO}/blob/main/audit/README.md`, link: "Read the report" },
    { label: "Gas", text: "An ordinary swap costs 161,771 gas, against 121,167 with no hook.", href: `${REPO}#gas`, link: "Read the gas table" },
  ];
  return (
    <section className="band" id="evidence" aria-labelledby="evidence-title">
      <h2 id="evidence-title">Don't trust us. Check every number.</h2>
      <p className="lead">
        It's all on-chain or in the repo. The README's{" "}
        <a href={`${REPO}#verify-in-30-seconds`}>Verify in 30 seconds</a> prints the slash straight from the chain.
      </p>
      <ul className="ledger">
        {rows.map((r) => (
          <li key={r.label}>
            <h3>{r.label}</h3>
            <p>{r.text}</p>
            <a href={r.href}>{r.link}</a>
          </li>
        ))}
      </ul>
    </section>
  );
}

const QUESTIONS = [
  {
    q: "Can someone push the price to get a curator slashed?",
    a: "No. A price pushed mid-epoch can only freeze a curator, which pulls its liquidity until the epoch ends. Slashes are scored once, at the end of the epoch, at its average price.",
  },
  {
    q: "What if a loss is bigger than the bond?",
    a: "Depositors are repaid up to the bond, never more. A curator can only manage a set multiple of its bond, so as the bond shrinks, so does the capital it is trusted with.",
  },
  {
    q: "Who has to run the settlement?",
    a: "Nobody has to. The first swap after an epoch ends scores it. Anyone can call settle to move capital between curators, and is paid a reward from slashed bonds for doing it.",
  },
  {
    q: "What does it cost traders?",
    a: "An ordinary swap costs 161,771 gas, against 121,167 in a pool with no hook. The breaker checks a slice at most once every 12 seconds.",
  },
  {
    q: "Is it audited?",
    a: "No. It's a hackathon build, tested with unit, fuzz, attack and invariant tests and checked with Slither. Every attack found so far is written up in the README.",
  },
  {
    q: "Can I try it?",
    a: "Yes, on Unichain Sepolia. Open the vault, connect a wallet, take test mETH and mUSDC from the faucet and deposit. Or run the whole demo on your machine with one command.",
  },
];

function Faq() {
  return (
    <section className="band" aria-labelledby="faq-title">
      <h2 id="faq-title">Questions</h2>
      <div className="faq">
        {QUESTIONS.map(({ q, a }) => (
          <details key={q}>
            <summary>{q}</summary>
            <p>{a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

function Closing() {
  return (
    <section className="closing" aria-labelledby="closing-title">
      <Rosette className="closing-seal" size={460} rings={SEAL} />
      <h2 id="closing-title">The manager's money goes first.</h2>
      <a className="button" href="/app">
        Open the live vault
      </a>
      <p>
        Test tokens on Unichain Sepolia, no real funds. To run it locally instead: <code>node script/demo.ts</code>
      </p>
    </section>
  );
}

function Footer() {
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

/** Counts from `from` down to `to` once, shortly after the page shows; at once if the reader prefers less motion. */
function useCountDown(from: number, to: number, ms: number): number {
  const [value, setValue] = useState(from);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setValue(to);
      return;
    }
    let frame = 0;
    let start = 0;
    const step = (t: number) => {
      start ||= t;
      const p = Math.min(1, (t - start) / ms);
      setValue(from + (to - from) * (1 - (1 - p) ** 3));
      if (p < 1) frame = requestAnimationFrame(step);
    };
    const delay = window.setTimeout(() => (frame = requestAnimationFrame(step)), 600);
    return () => {
      window.clearTimeout(delay);
      cancelAnimationFrame(frame);
    };
  }, [from, to, ms]);
  return value;
}
