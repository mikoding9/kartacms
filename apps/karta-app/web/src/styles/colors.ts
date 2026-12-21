/**
 * Colours for the visual style editor: a few sequential ramps for graduated
 * styles and a qualitative palette for categories. Written out as hex arrays
 * (ColorBrewer and viridis anchors) and interpolated in RGB, so no colour
 * library is needed.
 */

export const RAMPS = {
  blues: ["#eff6ff", "#bfdbfe", "#60a5fa", "#2563eb", "#1e3a8a"],
  greens: ["#f0fdf4", "#bbf7d0", "#4ade80", "#16a34a", "#14532d"],
  reds: ["#fff5f0", "#fcbba1", "#fb6a4a", "#cb181d", "#67000d"],
  "yellow-orange-red": ["#ffffcc", "#fed976", "#fd8d3c", "#e31a1c", "#800026"],
  viridis: ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"],
  "red-yellow-blue": ["#d7191c", "#fdae61", "#ffffbf", "#abd9e9", "#2c7bb6"],
} as const;

export type RampName = keyof typeof RAMPS;

export const RAMP_LABELS: Record<RampName, string> = {
  blues: "Blues",
  greens: "Greens",
  reds: "Reds",
  "yellow-orange-red": "Yellow – orange – red",
  viridis: "Viridis",
  "red-yellow-blue": "Red – yellow – blue (diverging)",
};

export const isRampName = (value: string): value is RampName => value in RAMPS;

/** Tableau 10: distinct colours for categories, repeated beyond ten. */
const QUALITATIVE = [
  "#4e79a7",
  "#f28e2b",
  "#e15759",
  "#76b7b2",
  "#59a14f",
  "#edc948",
  "#b07aa1",
  "#ff9da7",
  "#9c755f",
  "#bab0ac",
];

export function categoryColor(index: number): string {
  return QUALITATIVE[index % QUALITATIVE.length] ?? "#4e79a7";
}

function parseHex(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function toHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b]
    .map((channel) => Math.round(channel).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** `count` colours spread evenly along a ramp, from its first colour to its last. */
export function classColors(ramp: RampName, count: number): string[] {
  const anchors = RAMPS[ramp] ?? RAMPS.blues;
  if (count <= 1) return [anchors[anchors.length - 1] ?? "#2563eb"];
  const colors: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const position = (index / (count - 1)) * (anchors.length - 1);
    const lower = Math.floor(position);
    const upper = Math.min(lower + 1, anchors.length - 1);
    const t = position - lower;
    const a = parseHex(anchors[lower] ?? "#000000");
    const b = parseHex(anchors[upper] ?? "#000000");
    colors.push(
      toHex([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]),
    );
  }
  return colors;
}

/** True for `#rrggbb`, the only form the editor writes. */
export const isHexColor = (value: string) => /^#[0-9a-fA-F]{6}$/.test(value);
