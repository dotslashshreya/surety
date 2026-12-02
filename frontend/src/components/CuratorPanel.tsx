import { pct, usd } from "../model/format";
import type { CuratorView, PoolView } from "../model/view";
import { BehindMeter, BondMeter } from "./Meters";

function lastEpoch(c: CuratorView): string | null {
  if (c.lastSlash > 0) return `Slashed ${usd(c.lastSlashUsd)} last epoch`;
  if (c.lastFeeUsd > 0) return `Earned a ${usd(c.lastFeeUsd)} fee last epoch`;
  return null;
}

function Bay({ c }: { c: CuratorView }) {
  const note = lastEpoch(c);
  return (
    <article className={`bay bay--${c.status}`} aria-labelledby={`bay-${c.key}`}>
      <header className="bay-head">
        <h3 id={`bay-${c.key}`} className="bay-name">
          {c.name}
        </h3>
        <p className="bay-strategy">{c.strategy}</p>
        <p className={`status status--${c.status}`}>{c.statusText}</p>
      </header>
      <div className="meters">
        <BehindMeter behind={c.behind} frozen={c.status === "frozen"} />
        <BondMeter curator={c} />
      </div>
      <dl className="facts">
        <div>
          <dt>Manages</dt>
          <dd>
            {c.valueUsd < 1 ? (
              <span className="muted">Nothing yet</span>
            ) : (
              <>
                {usd(c.valueUsd)} <span className="muted">({pct(c.share, 0)} of the vault)</span>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Range</dt>
          <dd>{c.range ? `${usd(c.range.lo)} to ${usd(c.range.hi)}` : <span className="muted">None yet</span>}</dd>
        </div>
        {note && (
          <div>
            <dt>Last epoch</dt>
            <dd className={c.lastSlash > 0 ? "tone-slash" : "tone-gain"}>{note}</dd>
          </div>
        )}
      </dl>
    </article>
  );
}

export function CuratorPanel({ view }: { view: PoolView }) {
  return (
    <section className="instrument regal" aria-labelledby="curators-title">
      <header className="instrument-head">
        <h2 id="curators-title">Curators</h2>
        <p>
          Each curator is measured against a passive full-range position of the same size. Fall 5% behind and its
          liquidity is pulled out of the pool. When the epoch ends, the shortfall is paid from its bond.
        </p>
      </header>
      <div className="bays">
        {view.curators.length === 0 && <p className="muted">No curators have registered yet.</p>}
        {view.curators.map((c) => (
          <Bay key={c.key} c={c} />
        ))}
      </div>
      <p className="anchor-strip">
        <strong>Full-range anchor:</strong> {usd(view.anchorUsd)}, {pct(view.anchorShare, 0)} of the vault. It is never
        frozen, so the pool always has liquidity.
      </p>
    </section>
  );
}
