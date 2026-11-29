import type { DemoControls } from "../hooks/useDemo";

/** Local chain only: makes every beat of the video happen on cue. Hidden on testnet. */
export function DemoBar({ demo }: { demo: DemoControls }) {
  const off = demo.busy !== null;
  return (
    <section className="demobar" aria-labelledby="demo-title">
      <h2 id="demo-title">Demo controls</h2>
      <p className="muted">Local chain only. Hidden on testnet.</p>
      <div className="demobar-actions">
        <button type="button" className="btn btn--warn" disabled={off} onClick={demo.shock}>
          Price shock (−15%)
        </button>
        <button type="button" className="btn" disabled={off} onClick={demo.endEpoch}>
          End epoch
        </button>
        <button type="button" className="btn" disabled={off} onClick={demo.quietEpoch}>
          Quiet epoch
        </button>
        <button type="button" className="btn btn--quiet" disabled={off} onClick={demo.reset}>
          Reset
        </button>
      </div>
      {demo.message && (
        <p className="demobar-message" role="status">
          {demo.message}
        </p>
      )}
    </section>
  );
}
