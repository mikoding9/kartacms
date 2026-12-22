/**
 * The decoration in the main area's bottom-right corner (D-142): three wavy
 * bands laid as a mosaic of uneven tiles in the brand's earth colours, after
 * Paul Klee's square paintings. It sits behind the content, so cards and tables
 * cover it and only empty space shows it.
 */

const W = 520;
const H = 340;

/** Brand hues, light to dark: Wheat, Ochre, Sage, Clay, Moss, Soil. */
const HUES = ["#E8C98A", "#D9A441", "#7C8A4E", "#8C4A26", "#3F4A2A", "#4A2E1F"];
const BANDS = 3;
/** Rows each band is split into. */
const ROWS = 2;
/** Range of a tile's width. */
const MIN_WIDTH = 16;
const MAX_WIDTH = 52;
/** How far each corner may wander, for a hand-painted edge. */
const JITTER = 2.5;

/** A small deterministic random, so the mosaic is the same on every load. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** Height of band edge `edge` (0 is the top of the first band) at x. */
function bandEdge(x: number, edge: number) {
  if (edge >= BANDS) return H;
  const base = H * (0.3 + (edge / BANDS) * 0.6);
  return base + Math.sin((x / W) * Math.PI * 1.6 + edge * 1.1) * (26 - edge * 3) - (x / W) * 60;
}

function tiles() {
  const next = random(19);
  const wobble = () => (next() - 0.5) * 2 * JITTER;
  const shapes = [];
  for (let band = 0; band < BANDS; band++) {
    let x = 0;
    while (x < W) {
      const x2 = Math.min(W, x + MIN_WIDTH + next() * (MAX_WIDTH - MIN_WIDTH));
      for (let row = 0; row < ROWS; row++) {
        const at = (px: number, part: number) => {
          const top = bandEdge(px, band);
          return top + (bandEdge(px, band + 1) - top) * part;
        };
        const points = [
          [x + wobble(), at(x, row / ROWS) + wobble()],
          [x2 + wobble(), at(x2, row / ROWS) + wobble()],
          [x2 + wobble(), at(x2, (row + 1) / ROWS) + wobble()],
          [x + wobble(), at(x, (row + 1) / ROWS) + wobble()],
        ]
          .map(([px, py]) => `${px},${py}`)
          .join(" ");
        const shade = ((band + row / ROWS) / BANDS) * (HUES.length - 1);
        shapes.push(
          <polygon
            key={`${band}-${row}-${x}`}
            points={points}
            fill={HUES[Math.min(HUES.length - 1, Math.floor(shade + next() * 1.6))]}
            opacity={0.5 + next() * 0.5}
            stroke="var(--color-neutral-50)"
            strokeWidth={2}
            strokeLinejoin="round"
          />,
        );
      }
      x = x2;
    }
  }
  return shapes;
}

/** Built once: the mosaic never changes. */
const TILES = tiles();

export function Decoration() {
  return (
    <svg
      aria-hidden
      focusable="false"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMaxYMax meet"
      className="pointer-events-none absolute right-0 bottom-0 w-[min(46vw,560px)] opacity-25 select-none dark:opacity-15"
      style={{
        maskImage:
          "linear-gradient(to right, transparent, black 45%), linear-gradient(to bottom, transparent, black 30%)",
        maskComposite: "intersect",
      }}
    >
      {TILES}
    </svg>
  );
}
