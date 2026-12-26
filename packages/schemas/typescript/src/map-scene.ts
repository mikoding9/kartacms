/**
 * How a map changes its basemap and its scene (D-205), as MapLibre style parts.
 * Pure, and shared by karta-app's server, which assembles the style, and the map
 * editor, which shows the draft, so that both draw the same.
 *
 * Licensed MIT, like the rest of this package.
 */
import type { BasemapLook, MapScene } from "./map-design.ts";

/** The parts of a vector basemap that can be coloured or left out together. */
export const BASEMAP_GROUPS = ["land", "water", "roads", "buildings", "borders", "names"] as const;
export type BasemapGroup = (typeof BASEMAP_GROUPS)[number];

/** As much of a MapLibre style layer as is needed here. */
export interface BasemapLayer {
  id: string;
  type: string;
  "source-layer"?: unknown;
  layout?: unknown;
  paint?: unknown;
}

/** Where a layer of the map is drawn: absent for above the whole basemap. */
export const BELOW = ["names", "buildings"] as const;
export type Below = (typeof BELOW)[number];

type Values = Record<string, unknown>;
const isObject = (value: unknown): value is Values =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------- groups

/** By the names of the usual tile schemas: OpenMapTiles, Protomaps, Shortbread, Mapbox Streets. */
const NAMED: readonly [BasemapGroup, RegExp][] = [
  ["buildings", /building/],
  ["borders", /boundar|border|admin/],
  ["roads", /transport|road|highway|street|rail|tunnel|bridge|ferr|path/],
  ["water", /water|ocean|river|lake|marine|\bsea\b/],
  ["land", /land|earth|park|aero|airport|green|wood|forest|site|sand|ice|contour|hill|mountain/],
];

const named = (name: string) => NAMED.find(([, words]) => words.test(name.toLowerCase()))?.[0];

/** The group a basemap's layer belongs to; null when nothing tells. */
export function basemapGroup(layer: BasemapLayer): BasemapGroup | null {
  if (layer.type === "background") return "land";
  const source = typeof layer["source-layer"] === "string" ? layer["source-layer"] : "";
  // One-way arrows and other signs on the road are part of it; every other sign is a name.
  if (layer.type === "symbol") {
    const layout = isObject(layer.layout) ? layer.layout : {};
    return layout["text-field"] === undefined && named(source) === "roads" ? "roads" : "names";
  }
  // Shaded pictures of the ground, under the shapes.
  if (["raster", "hillshade", "color-relief"].includes(layer.type)) return "land";
  return named(source) ?? named(layer.id) ?? null;
}

/**
 * Where to put a layer among those of the basemap, as an index. Names: before the
 * signs at the top, not those between the roads. Buildings: before the first of
 * them. The top when the basemap has none.
 */
export function placeBelow(layers: readonly BasemapLayer[], below: Below | null): number {
  if (below === null) return layers.length;
  const names = layers.findLastIndex((layer) => layer.type !== "symbol") + 1;
  if (below === "names") return names;
  const building = layers.findIndex((layer) => basemapGroup(layer) === "buildings");
  return building === -1 ? names : building;
}

// ---------------------------------------------------------------- colours

interface Hsl {
  h: number;
  s: number;
  l: number;
  a: number;
}

const between = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function fromRgb(r: number, g: number, b: number, a: number): Hsl {
  const [x, y, z] = [r / 255, g / 255, b / 255];
  const max = Math.max(x, y, z);
  const min = Math.min(x, y, z);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l: l * 100, a };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === x ? ((y - z) / d + 6) % 6 : max === y ? (z - x) / d + 2 : (x - y) / d + 4;
  return { h: h * 60, s: s * 100, l: l * 100, a };
}

const KNOWN: Record<string, string> = {
  white: "#ffffff",
  black: "#000000",
  gray: "#808080",
  grey: "#808080",
};

/** A colour as basemaps write it; null for any other text. */
export function readColor(text: string): Hsl | null {
  const value = KNOWN[text.trim().toLowerCase()] ?? text.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value)?.[1];
  if (hex) {
    const long = hex.length < 5 ? [...hex].map((c) => c + c).join("") : hex;
    const at = (i: number) => Number.parseInt(long.slice(i, i + 2), 16);
    return fromRgb(at(0), at(2), at(4), long.length === 8 ? at(6) / 255 : 1);
  }
  const call = /^(rgb|hsl)a?\(([^()]*)\)$/.exec(value);
  if (!call) return null;
  const parts = (call[2] as string).split(/[\s,/]+/).filter(Boolean);
  const [x, y, z, a = 1] = parts.map((part, i) =>
    part.endsWith("%") && (i === 3 || call[1] === "rgb")
      ? (Number.parseFloat(part) / 100) * (i === 3 ? 1 : 255)
      : Number.parseFloat(part),
  );
  if (x === undefined || y === undefined || z === undefined) return null;
  if (![x, y, z, a].every(Number.isFinite)) return null;
  return call[1] === "rgb" ? fromRgb(x, y, z, a) : { h: ((x % 360) + 360) % 360, s: y, l: z, a };
}

const round = (value: number) => Math.round(value * 10) / 10;
const writeColor = ({ h, s, l, a }: Hsl) =>
  `hsla(${round(h)}, ${round(s)}%, ${round(l)}%, ${Math.round(a * 1000) / 1000})`;

/** Every colour in a value: a text, an expression or an older function with stops. */
function eachColor(value: unknown, change: (color: Hsl) => Hsl): unknown {
  if (typeof value === "string") {
    const color = readColor(value);
    return color ? writeColor(change(color)) : value;
  }
  if (Array.isArray(value)) return value.map((item) => eachColor(item, change));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, eachColor(item, change)]),
    );
  }
  return value;
}

const COLORS = [
  "background-color",
  "fill-color",
  "fill-outline-color",
  "fill-extrusion-color",
  "line-color",
  "circle-color",
  "text-color",
] as const;

/** The colour the group mostly has, by its lightness; null for a group without a colour. */
function usualColor(group: BasemapGroup, layers: readonly BasemapLayer[]): Hsl | null {
  const found: Hsl[] = [];
  for (const layer of layers) {
    const paint = isObject(layer.paint) ? layer.paint : {};
    for (const key of COLORS) {
      eachColor(paint[key], (color) => {
        found.push(color);
        return color;
      });
    }
    // The ground itself is what the rest of the land lies on.
    if (group === "land" && layer.type === "background" && found.length > 0) {
      return found[0] ?? null;
    }
  }
  found.sort((a, b) => a.l - b.l);
  return found[Math.floor(found.length / 2)] ?? null;
}

/** The lightness the group mostly has: what differs from it stays that much lighter or darker. */
const usualLightness = (group: BasemapGroup, layers: readonly BasemapLayer[]): number =>
  usualColor(group, layers)?.l ?? 50;

function writeHex({ h, s, l }: Hsl): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const part = (n: number) => {
    const k = (n + h / 30) % 12;
    const value = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(between(value, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${part(0)}${part(8)}${part(4)}`;
}

/**
 * The colour each group of a basemap mostly has, as `#rrggbb`: what the editor shows
 * for a group before a colour is chosen. A group the basemap lacks is left out.
 */
export function basemapColors(
  layers: readonly BasemapLayer[],
): Partial<Record<BasemapGroup, string>> {
  const colors: Partial<Record<BasemapGroup, string>> = {};
  for (const group of BASEMAP_GROUPS) {
    const color = usualColor(
      group,
      layers.filter((layer) => basemapGroup(layer) === group),
    );
    if (color) colors[group] = writeHex(color);
  }
  return colors;
}

function recolored<L extends BasemapLayer>(layer: L, to: Hsl, usual: number): L {
  // A picture of the ground, or a pattern, has colours that can't be changed.
  const paint = isObject(layer.paint) ? layer.paint : {};
  if (layer.type === "raster" || paint["fill-pattern"] !== undefined) return hidden(layer);
  // Names are to be read: all in the colour asked for.
  const spread = layer.type === "symbol" ? 0 : 0.7;
  const change = (color: Hsl): Hsl => ({
    h: to.h,
    s: to.s,
    // Closer than they were, so that a dark colour doesn't end in black and white.
    l: between(to.l + (color.l - usual) * spread, 0, 100),
    a: color.a,
  });
  const next: Values = { ...paint };
  for (const key of COLORS) {
    if (paint[key] !== undefined) next[key] = eachColor(paint[key], change);
  }
  if (layer.type === "symbol" && paint["text-halo-color"] !== undefined) {
    // Names are read by their edge: light around dark letters, and the other way round.
    next["text-halo-color"] = eachColor(paint["text-halo-color"], ({ a }) => ({
      h: to.h,
      s: Math.min(to.s, 30),
      l: to.l > 55 ? 8 : 98,
      a,
    }));
  }
  return { ...layer, paint: next };
}

const hidden = <L extends BasemapLayer>(layer: L): L => ({
  ...layer,
  layout: { ...(isObject(layer.layout) ? layer.layout : {}), visibility: "none" },
});

/** The paint of a basemap of pictures; empty for one that is left as it comes. */
export function picturePaint(picture: BasemapLook["picture"]): Values {
  const { brightness = 0, contrast = 0, saturation = 0, hue = 0 } = picture ?? {};
  return {
    ...(brightness > 0 ? { "raster-brightness-min": brightness / 100 } : {}),
    ...(brightness < 0 ? { "raster-brightness-max": 1 + brightness / 100 } : {}),
    ...(contrast ? { "raster-contrast": contrast / 100 } : {}),
    ...(saturation ? { "raster-saturation": saturation / 100 } : {}),
    ...(hue ? { "raster-hue-rotate": hue } : {}),
  };
}

/** The basemap's layers as the map wants them. The ones given stay as they are. */
export function styleBasemap<L extends BasemapLayer>(
  layers: readonly L[],
  look: BasemapLook | undefined,
): L[] {
  if (!look) return [...layers];
  // Only pictures: then there is nothing to tell apart.
  if (layers.every((layer) => layer.type === "raster")) {
    const paint = picturePaint(look.picture);
    return layers.map((layer) => ({
      ...layer,
      paint: { ...(isObject(layer.paint) ? layer.paint : {}), ...paint },
    }));
  }
  const groupOf = new Map(layers.map((layer) => [layer, basemapGroup(layer)]));
  const usual = new Map<BasemapGroup, number>();
  return layers.map((layer) => {
    const group = groupOf.get(layer) ?? null;
    const wish = group && look.groups?.[group];
    if (!group || !wish) return layer;
    // Without a ground there would be nothing behind the rest.
    if (wish.hidden) return layer.type === "background" ? layer : hidden(layer);
    const color = wish.color ? readColor(wish.color) : null;
    if (!color) return layer;
    let lightness = usual.get(group);
    if (lightness === undefined) {
      lightness = usualLightness(
        group,
        layers.filter((other) => groupOf.get(other) === group),
      );
      usual.set(group, lightness);
    }
    return recolored(layer, color, lightness);
  });
}

// ---------------------------------------------------------------- scene

/** The source of the ground's heights. No layer's source can have this name: a slug isn't empty. */
export const TERRAIN_SOURCE = "karta::terrain";

/** The parts of a MapLibre style that a scene sets; one it leaves out stays the basemap's. */
export interface SceneStyle {
  projection?: { type: "globe" | "mercator" };
  sky?: Values;
  light?: Values;
}

export function sceneStyle(scene: MapScene | undefined): SceneStyle {
  if (!scene) return {};
  const { sky, light, terrain } = scene;
  // MapLibre draws no names and points on a globe with terrain: the ground's shape wins.
  const globe = terrain ? false : scene.globe;
  return {
    ...(globe === undefined ? {} : { projection: { type: globe ? "globe" : "mercator" } }),
    ...(sky || globe ? { sky: skyStyle(sky ?? {}) } : {}),
    ...(light ? { light: lightStyle(light) } : {}),
  };
}

/** How far the map can be tilted: far enough to see the sky, where there is one. */
export const maxPitch = (scene: MapScene | undefined): number =>
  scene?.sky || scene?.terrain ? 85 : 60;

function skyStyle({ color, horizon, haze = 50 }: NonNullable<MapScene["sky"]>): Values {
  return {
    "sky-color": color ?? "#88c6fc",
    "horizon-color": horizon ?? "#ffffff",
    "fog-color": horizon ?? "#ffffff",
    // 1: no haze on the ground, 0: from the viewer's feet.
    "fog-ground-blend": 1 - haze / 100,
    "horizon-fog-blend": 0.5,
    "sky-horizon-blend": 0.8,
    // Around the globe, and gone once the map is flat.
    "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 1, 5, 1, 7, 0],
  };
}

function lightStyle(light: NonNullable<MapScene["light"]>): Values {
  const { direction = 210, height = 60, strength = 50, color = "#ffffff" } = light;
  return {
    anchor: "map",
    color,
    intensity: strength / 100,
    // Distance, degrees from north, and degrees down from straight above.
    position: [1.15, direction, 90 - height],
  };
}
