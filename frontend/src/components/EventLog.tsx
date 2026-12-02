import { clock } from "../model/format";
import type { PoolView } from "../model/view";

export function EventLog({ view }: { view: PoolView }) {
  return (
    <section className="log" aria-labelledby="log-title">
      <h2 id="log-title">What happened</h2>
      {view.feed.length === 0 && (
        <p className="muted">
          {view.historyComplete ? "Nothing yet: the first epoch is still running." : "Reading the pool's history…"}
        </p>
      )}
      <ol className="log-list" aria-live="polite">
        {view.feed.slice(0, 14).map((e) => (
          <li key={e.key} className={`log-item log-item--${e.tone}`}>
            <time className="log-time">{clock(e.time)}</time>
            <p className="log-text">{e.text}</p>
          </li>
        ))}
      </ol>
      {view.feed.length > 0 && !view.historyComplete && <p className="muted">Still reading the rest of the history…</p>}
    </section>
  );
}
