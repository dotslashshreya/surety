// The header's price line: spot, and the 5-minute average the breaker reads.
export const AVERAGE_WINDOW = 300; // seconds

export interface PricePoint {
  t: number;
  spot: number;
  avg: number;
}

export interface PriceAt {
  t: number;
  p: number;
}

/** Time-weighted mean price over the last `window` seconds of a step-function history. */
export function twap(history: PriceAt[], now: number, window: number): number {
  if (history.length === 0) return 0;
  const start = Math.max(now - window, history[0].t);
  if (now <= start) return history[history.length - 1].p;
  let acc = 0;
  for (let i = 0; i < history.length; i++) {
    const from = Math.max(history[i].t, start);
    const to = i + 1 < history.length ? Math.min(history[i + 1].t, now) : now;
    if (to > from) acc += history[i].p * (to - from);
  }
  return acc / (now - start);
}

/** The spot price at time `t`: the last price set at or before it. */
export function spotAt(history: PriceAt[], t: number): number {
  let p = history[0].p;
  for (const h of history) {
    if (h.t > t) break;
    p = h.p;
  }
  return p;
}

/** Spot and the 5-minute average, sampled over the `span` seconds up to `now` (or since the first price). */
export function priceSeries(history: PriceAt[], now: number, span = 1800, points = 90): PricePoint[] {
  const start = Math.min(now, Math.max(history[0].t, now - span));
  const out: PricePoint[] = [];
  for (let i = 0; i <= points; i++) {
    const t = start + ((now - start) * i) / points;
    out.push({ t, spot: spotAt(history, t), avg: twap(history, t, AVERAGE_WINDOW) });
  }
  return out;
}
