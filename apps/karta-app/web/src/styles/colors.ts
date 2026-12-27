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

/**
 * Distinct colours for categories: Tableau 10, then forty more for long lists
 * (D-233), repeated beyond fifty. Each of the forty is the one farthest from all
 * before it, from white and from the grey of "other values", in OKLab, where
 * distance is how different two colours look; neither very dark, very light nor
 * glaring (lightness 0.32 to 0.9, chroma 0.16 at most). So any first part of the
 * list is as far apart as it can be, and no two of the fifty are closer than the
 * closest two of Tableau's ten.
 */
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
  "#5a0f3c",
  "#005a00",
  "#003c96",
  "#1effe1",
  "#962d00",
  "#873c87",
  "#d296ff",
  "#003c3c",
  "#4ba5ff",
  "#4b5a5a",
  "#d2d2ff",
  "#69d278",
  "#696900",
  "#5a2d00",
  "#8778e1",
  "#b4a500",
  "#ffd2b4",
  "#00d2ff",
  "#b4f096",
  "#4b1e78",
  "#b43c5a",
  "#008769",
  "#5a4bb4",
  "#870f4b",
  "#a5e1d2",
  "#5a9696",
  "#e178c3",
  "#c37800",
  "#d28778",
  "#a5b4f0",
  "#a55ab4",
  "#4b3c5a",
  "#ffb4ff",
  "#00781e",
  "#b44b00",
  "#875a69",
  "#005a87",
  "#2d87e1",
  "#694b0f",
  "#78000f",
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
