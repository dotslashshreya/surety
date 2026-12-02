import { amount, pct, usd } from "../model/format";
import { BREAKER, type CuratorView } from "../model/view";
import { useCountTo } from "./useCountTo";

const SCALE = 0.12; // the meter reads 0–12% behind

/** How far a curator is behind its benchmark, with the breaker (5%) and bond-used-up (10%) lines. */
export function BehindMeter({ behind, frozen }: { behind: number | null; frozen: boolean }) {
  const value = behind ?? 0;
  const fill = Math.min(value, SCALE) / SCALE;
  const tone = frozen ? "frozen" : value >= BREAKER * 0.6 ? "warning" : "steady";
  const at = (f: number) => `${(f / SCALE) * 100}%`;
  return (
    <figure className="meter-wrap">
      <div
        className={`meter meter--${tone}`}
        role="meter"
        aria-label="Behind its benchmark"
        aria-valuemin={0}
        aria-valuemax={SCALE * 100}
        aria-valuenow={Number((value * 100).toFixed(1))}
        aria-valuetext={
          behind === null ? "Not managing a slice." : `${pct(value)} behind its benchmark. The breaker trips at 5%.`
        }
      >
        <div className="meter-fill" style={{ height: `${fill * 100}%` }} />
        <div className="meter-line meter-line--breaker" style={{ bottom: at(BREAKER) }} />
        <div className="meter-line meter-line--bond" style={{ bottom: at(0.1) }} />
      </div>
      <div className="meter-scale" aria-hidden="true">
        <span style={{ bottom: at(0.1) }}>Bond used up</span>
        <span style={{ bottom: at(BREAKER) }}>Breaker</span>
      </div>
      <figcaption className="reading">
        <span className="reading-value">{behind === null ? "–" : pct(behind)}</span>
        <span className="reading-label">behind benchmark</span>
      </figcaption>
    </figure>
  );
}

/** The bond left, against the bond posted. The last slash shows as a red band above it. */
export function BondMeter({ curator: c }: { curator: CuratorView }) {
  const start = c.bondStart ?? c.bond; // until the registration has been read, the bond is all that's known
  const left = start > 0 ? c.bond / start : 0;
  const slashed = start > 0 ? Math.min(c.lastSlash, start - c.bond) / start : 0;
  const of = c.bondStart === null ? "" : ` of ${amount(Number(c.bondStart.toFixed(2)))}`;
  // Counts in the bond's own token, so only a slash moves it down, never a price change.
  const [shown, moving] = useCountTo(c.bond);
  const dropping = moving && shown > c.bond;
  return (
    <figure className="meter-wrap">
      <div
        className="meter meter--bond"
        role="meter"
        aria-label="Bond left"
        aria-valuemin={0}
        aria-valuemax={start}
        aria-valuenow={c.bond}
        aria-valuetext={`${amount(c.bond)}${of} ${c.bondSymbol} bond left`}
      >
        <div className="meter-fill" style={{ height: `${left * 100}%` }} />
        {slashed > 0 && (
          <div className="meter-slash" style={{ bottom: `${left * 100}%`, height: `${slashed * 100}%` }} />
        )}
      </div>
      <figcaption className="reading">
        <span className={`reading-value${dropping ? " reading-value--dropping" : ""}`}>{usd(shown * c.unitUsd)}</span>
        <span className="reading-label">
          bond: {amount(Number(shown.toFixed(2)))}
          {of} {c.bondSymbol}
        </span>
      </figcaption>
    </figure>
  );
}
