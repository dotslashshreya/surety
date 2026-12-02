// Surety's mark: a guilloche rosette, the engraved pattern printed on bond certificates. Shared by both pages.
import { useMemo } from "react";

export interface Ring {
  radius: number; // of the ring's middle, as a share of the half-size
  swing: number; // how far each line waves in and out, same units
  waves: number; // waves per turn
  lines: number; // lines in the ring, each shifted a little along the wave
}

/** The brand mark's rings. */
export const MARK: Ring[] = [{ radius: 0.6, swing: 0.6, waves: 5, lines: 3 }];

/** Overlapping sine rings; pass a fixed `rings` array so the path is drawn once. */
export function Rosette({ size, rings, className }: { size: number; rings: Ring[]; className?: string }) {
  const d = useMemo(() => {
    const c = size / 2;
    const parts: string[] = [];
    for (const ring of rings) {
      for (let k = 0; k < ring.lines; k++) {
        const turn = (2 * Math.PI * k) / ring.lines; // each line shifted along the wave, so the lines weave
        const points: string[] = [];
        for (let i = 0; i <= 360; i++) {
          const t = (i / 360) * 2 * Math.PI;
          const r = c * (ring.radius + ring.swing * Math.sin(ring.waves * t + turn) * 0.5);
          points.push(`${(c + r * Math.cos(t)).toFixed(1)} ${(c + r * Math.sin(t)).toFixed(1)}`);
        }
        parts.push(`M${points.join("L")}Z`);
      }
    }
    return parts.join("");
  }, [size, rings]);
  return (
    <svg className={`rosette ${className ?? ""}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
