import { CuratorPanel } from "./components/CuratorPanel";
import { DemoBar } from "./components/DemoBar";
import { DepositPanel } from "./components/DepositPanel";
import { EventLog } from "./components/EventLog";
import { Header } from "./components/Header";
import { chain, deployment, isLocal, rpcUrl, type Deployment } from "./chain/config";
import { useDemo } from "./hooks/useDemo";
import { usePool } from "./hooks/usePool";
import { buildView } from "./model/view";

const REPO = "https://github.com/dotslashshreya/surety";

export default function App() {
  if (!deployment) {
    return (
      <Notice title="Not deployed yet">
        There is no deployment for {chain.name}.{" "}
        {isLocal ? "Start anvil, run script/local.sh, and reload." : "Check back shortly."}
      </Notice>
    );
  }
  return <Dashboard deployment={deployment} />;
}

function Dashboard({ deployment: d }: { deployment: Deployment }) {
  const pool = usePool(d);
  const demo = useDemo(d);

  if (!pool.data) {
    return pool.isError ? (
      <Notice title="Can't read the pool">
        Nothing answered at {rpcUrl}, or the contracts there don't match this deployment. {isLocal && "Rerun script/local.sh."}
      </Notice>
    ) : (
      <Notice title="Reading the pool">One moment.</Notice>
    );
  }

  const view = buildView(pool.data.snapshot, pool.data.history, d, pool.now);
  return (
    <div className="app">
      <Header view={view} now={pool.now} />
      {pool.isError && (
        <p className="notice" role="status">
          The chain stopped answering. Showing the last reading.
        </p>
      )}
      {isLocal && <DemoBar demo={demo} />}
      <main className="layout">
        <CuratorPanel view={view} />
        <DepositPanel deployment={d} pool={pool.data} view={view} now={pool.now} />
        <EventLog view={view} />
      </main>
      <footer className="footer">
        <a href={REPO}>Code on GitHub</a>
        <a href={`${REPO}#gas`}>Gas table</a>
        <a href={`${REPO}/blob/main/audit/README.md`}>Static analysis</a>
      </footer>
    </div>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="app">
      <header className="masthead">
        <div className="brand">
          <p className="wordmark">Surety</p>
          <p className="pitch">The first LP manager who pays you back when they lose.</p>
        </div>
      </header>
      <section className="instrument" aria-live="polite">
        <h2>{title}</h2>
        <p>{children}</p>
      </section>
    </div>
  );
}
