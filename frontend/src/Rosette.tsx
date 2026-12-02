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

const BAND_W = 1200;
const BAND_H = 40;

/** A guilloche ribbon, the wavy engraved band along a banknote's border: interlaced sine lines across the width. */
export function GuillocheBand({ className }: { className?: string }) {
  const d = useMemo(() => {
    const parts: string[] = [];
    const lines = 6;
    const waves = 34;
    for (let k = 0; k < lines; k++) {
      const phase = (2 * Math.PI * k) / lines;
      const points: string[] = [];
      for (let i = 0; i <= 900; i++) {
        const t = (i / 900) * 2 * Math.PI * waves;
        const y = BAND_H / 2 + BAND_H * 0.42 * Math.sin(t + phase) * Math.cos(t / 9 + phase / 2);
        points.push(`${((i / 900) * BAND_W).toFixed(1)} ${y.toFixed(1)}`);
      }
      parts.push(`M${points.join("L")}`);
    }
    return parts.join("");
  }, []);
  return (
    <svg
      className={`ribbon ${className ?? ""}`}
      viewBox={`0 0 ${BAND_W} ${BAND_H}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/** A rubber stamp pressed onto a certificate: a double ring, a line of text around it, a word in the middle.
 *  The ink is speckled with noise so it reads as stamped, not drawn. Decorative: the page says the same in text. */
export function Stamp({ ring, word, className }: { ring: string; word: string; className?: string }) {
  return (
    <svg className={`stamp ${className ?? ""}`} viewBox="0 0 140 140" aria-hidden="true">
      <defs>
        <path id="stamp-arc" d="M70,70 m-56,0 a56,56 0 1,1 112,0 a56,56 0 1,1 -112,0" />
        <filter id="stamp-ink">
          <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="7" result="noise" />
          <feColorMatrix in="noise" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -2.2 1.75" result="mask" />
          <feComposite in="SourceGraphic" in2="mask" operator="in" />
        </filter>
      </defs>
      <g filter="url(#stamp-ink)">
        <circle cx="70" cy="70" r="66" fill="none" stroke="currentColor" strokeWidth="3.5" />
        <circle cx="70" cy="70" r="46" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <text className="stamp-ring" fill="currentColor">
          <textPath href="#stamp-arc" textLength="348" lengthAdjust="spacing">
            {ring}
          </textPath>
        </text>
        <text className="stamp-word" x="70" y="80" textAnchor="middle" fill="currentColor">
          {word}
        </text>
      </g>
    </svg>
  );
}
