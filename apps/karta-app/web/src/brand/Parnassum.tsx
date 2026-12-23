/**
 * The brand's painting (D-148, D-150), after Paul Klee's "Ad Parnassum" (1932):
 * a mosaic of small dabs in the brand's earth colours over a dark ground, a
 * mountain outlined in wheat with a door at its foot, and one light that drifts
 * slowly. Drawn as SVG from a seed that changes each day, so the composition
 * varies while the picture stays the same. Beside the sign-in form (tall) and
 * behind the public catalogue's heading (wide, the mountain to the right).
 *
 * Motion: the dabs fade in outwards from the light, then the outline draws
 * itself, then only the light moves. None of it with prefers-reduced-motion.
 */
import { type CSSProperties, memo, type ReactNode } from "react";

/** Brand hues, light to dark: Wheat, Ochre, Sage, Clay, Moss, Soil. */
const HUES = ["#E8C98A", "#D9A441", "#7C8A4E", "#8C4A26", "#3F4A2A", "#4A2E1F"];
const WHEAT = "#E8C98A";
/** The painting's ground, also the colour behind it while it loads. */
export const PARNASSUM_GROUND = "#3a2a1e";

/** Distance between dabs. */
const STEP = 22;

/** A small deterministic random. */
export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** The same painting all day, another tomorrow. */
export const todaysSeed = (now = Date.now()) => Math.floor(now / 86_400_000);

const STYLE = `
@media (prefers-reduced-motion: no-preference) {
  .karta-art .dab { opacity: 0; animation: karta-art-in 900ms ease-out forwards; animation-delay: var(--d); }
  .karta-art .line { stroke-dasharray: var(--len); stroke-dashoffset: var(--len); animation: karta-art-draw 2600ms ease-in-out forwards; animation-delay: var(--d); }
  .karta-art .light { animation: karta-art-light 40s ease-in-out infinite alternate; }
}
@keyframes karta-art-in { to { opacity: var(--o); } }
@keyframes karta-art-draw { to { stroke-dashoffset: 0; } }
@keyframes karta-art-light { to { transform: translate(-60px, 40px); } }
`;

const vars = (values: Record<string, string | number>) => values as CSSProperties;

/** The shape of the canvas: tall beside a form, wide behind a heading. */
export type ParnassumFormat = "tall" | "wide";

const FORMATS: Record<
  ParnassumFormat,
  { width: number; height: number; peakX: [number, number]; peakY: [number, number] }
> = {
  // Peak near the middle.
  tall: { width: 900, height: 1000, peakX: [0.42, 0.58], peakY: [0.32, 0.4] },
  // Peak to the right, leaving the left calm for text.
  wide: { width: 1600, height: 480, peakX: [0.66, 0.8], peakY: [0.18, 0.3] },
};

/** The dabs, the light's place and the mountain, for one seed and format. */
export function paint(seed: number, format: ParnassumFormat = "tall") {
  const { width: W, height: H, peakX, peakY } = FORMATS[format];
  const next = random(seed * 13 + 5);
  const between = ([low, high]: [number, number]) => low + next() * (high - low);
  const peak = { x: W * between(peakX), y: H * between(peakY) };
  // The light sits above the peak and a little to its right.
  const light = {
    x: peak.x + W * (next() * 0.12 - 0.02),
    y: Math.max(H * 0.12, peak.y - H * 0.1),
  };
  const diagonal = Math.hypot(W, H);
  const dabs: ReactNode[] = [];
  for (let row = 0; row * STEP < H + STEP; row++) {
    for (let col = 0; col * STEP < W + STEP; col++) {
      const x = col * STEP + (row % 2) * (STEP / 2) + (next() - 0.5) * 4;
      const y = row * STEP + (next() - 0.5) * 4;
      const distance = Math.hypot(x - light.x, y - light.y) / diagonal;
      // Light near the light, earth towards the edges, the mountain in middle tones.
      const inMountain = y > peak.y && Math.abs(x - peak.x) < (y - peak.y) * 0.75;
      const tone = inMountain ? 0.45 + next() * 0.35 : distance * 1.6 + next() * 0.35;
      const size = STEP * (0.32 + next() * 0.16);
      const opacity = 0.6 + next() * 0.4;
      dabs.push(
        <rect
          key={`${row}-${col}`}
          className="dab"
          x={x - size / 2}
          y={y - size / 2}
          width={size}
          height={size}
          rx={size * 0.35}
          transform={`rotate(${((next() - 0.5) * 30).toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)})`}
          fill={HUES[Math.min(HUES.length - 1, Math.floor(Math.min(0.999, tone) * HUES.length))]}
          opacity={opacity}
          style={vars({ "--d": `${Math.round(distance * 2400)}ms`, "--o": opacity.toFixed(2) })}
        />,
      );
    }
  }
  return { width: W, height: H, dabs, light, peak };
}

/**
 * Memoised: its props are plain values, and the page around it re-renders on
 * every keystroke in the sign-in form, which would otherwise paint it again.
 */
export const Parnassum = memo(function Parnassum({
  seed = todaysSeed(),
  format = "tall",
  testId,
}: {
  seed?: number;
  format?: ParnassumFormat;
  testId?: string;
}) {
  const { width: W, height: H, dabs, light, peak } = paint(seed, format);
  const spread = (H - peak.y) * 0.75;
  const door = Math.min(27, spread * 0.12);
  const glow = `karta-art-glow-${format}`;
  return (
    <svg
      aria-hidden
      focusable="false"
      data-testid={testId}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMidYMid slice"
      className="karta-art absolute inset-0 h-full w-full"
    >
      <style>{STYLE}</style>
      <defs>
        <radialGradient id={glow}>
          <stop offset="0%" stopColor="#fff3d6" stopOpacity={0.55} />
          <stop offset="100%" stopColor="#fff3d6" stopOpacity={0} />
        </radialGradient>
      </defs>
      <rect width={W} height={H} fill={PARNASSUM_GROUND} />
      {dabs}
      <g fill="none" stroke={WHEAT} strokeLinejoin="round" opacity={0.85}>
        <path
          className="line"
          d={`M${peak.x - spread},${H} L${peak.x},${peak.y} L${peak.x + spread},${H}`}
          strokeWidth={4}
          style={vars({ "--len": Math.ceil(spread * 2.6), "--d": "1200ms" })}
        />
        <path
          className="line"
          d={`M${peak.x - door},${H} V${H - door * 5} H${peak.x + door} V${H}`}
          strokeWidth={3.5}
          style={vars({ "--len": Math.ceil(door * 12), "--d": "2200ms" })}
        />
      </g>
      <circle
        className="light"
        cx={light.x}
        cy={light.y}
        r={Math.min(W, H) * 0.26}
        fill={`url(#${glow})`}
        style={{ mixBlendMode: "screen" }}
      />
    </svg>
  );
});
