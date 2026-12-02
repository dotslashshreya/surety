import { CuratorPanel } from "./components/CuratorPanel";
import { DemoBar } from "./components/DemoBar";
import { DepositPanel } from "./components/DepositPanel";
import { EventLog } from "./components/EventLog";
import { Header } from "./components/Header";
import { chain, deployment, isLocal, rpcUrl, type Deployment } from "./chain/config";
import { useDemo } from "./hooks/useDemo";
import { usePool } from "./hooks/usePool";
import { buildView } from "./model/view";
import { LivePill, SiteFooter, SiteNav } from "./site/Site";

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
    <Shell header={<Header view={view} now={pool.now} />}>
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
    </Shell>
  );
}

/** The site's nav and footer around the vault, as on the landing page. The page header is the vault's one black
 *  section; the panels sit on paper below it. */
function Shell({ header, children }: { header?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="site">
      <div className="wrap">
        <SiteNav action={<LivePill>{isLocal ? "Local Anvil chain" : `Live on ${chain.name}`}</LivePill>} />
      </div>
      {header && (
        <div className="dark vault-band">
          <div className="wrap">{header}</div>
        </div>
      )}
      <div className="wrap app">{children}</div>
      <div className="wrap">
        <SiteFooter />
      </div>
    </div>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Shell>
      <section className="instrument regal notice-panel" aria-live="polite">
        <h1>{title}</h1>
        <p>{children}</p>
      </section>
    </Shell>
  );
}
