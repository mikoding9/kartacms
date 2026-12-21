import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** packages/schemas/styles, from src/registry or dist/registry alike. */
const STYLES_DIR = fileURLToPath(
  new URL("../../../../../packages/schemas/styles/", import.meta.url),
);

export type StyleFamily = "point" | "line" | "polygon" | "geometry";

/**
 * A layer's style: MapLibre style layers without a source, and optional
 * metadata (the visual editor keeps its settings in `metadata["karta:editor"]`,
 * D-062). `source-layer` is kept only by vector remote layers, whose tiles hold
 * their own layers; the style validation checks it (src/styles/validate.ts).
 */
export const LayerStyleSpec = z.object({
  layers: z
    .array(
      z
        .object({ id: z.string().min(1), type: z.string().min(1) })
        .catchall(z.unknown())
        .refine((l) => !("source" in l), {
          message: "a layer style must not name its source; the style service adds it",
        }),
    )
    .min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type LayerStyleSpec = z.infer<typeof LayerStyleSpec>;

/** Point, MultiPointZ, ... → the family of starting style that fits it. */
export function styleFamily(geometryType: string): StyleFamily {
  const base = geometryType
    .replace(/(ZM|Z|M)$/, "")
    .replace(/^Multi/, "")
    .toLowerCase();
  if (base === "point") return "point";
  if (base === "linestring" || base === "curve" || base === "compoundcurve") return "line";
  if (base === "polygon" || base === "surface" || base === "curvepolygon") return "polygon";
  return "geometry";
}

const cache = new Map<StyleFamily, LayerStyleSpec>();

/** The starting style for a geometry type, read from the schemas package (D-049). */
export function startingStyle(geometryType: string, dir = STYLES_DIR): LayerStyleSpec {
  const family = styleFamily(geometryType);
  let spec = dir === STYLES_DIR ? cache.get(family) : undefined;
  if (!spec) {
    const file = `${dir}${family}.json`;
    const parsed = LayerStyleSpec.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success) {
      throw new Error(`Invalid starting style ${file}:\n${z.prettifyError(parsed.error)}`);
    }
    spec = parsed.data;
    if (dir === STYLES_DIR) cache.set(family, spec);
  }
  return structuredClone(spec);
}

/** All four starting styles by family, as karta.register_layer takes them (D-058). */
export function allStartingStyles(dir = STYLES_DIR): Record<StyleFamily, LayerStyleSpec> {
  return {
    point: startingStyle("Point", dir),
    line: startingStyle("LineString", dir),
    polygon: startingStyle("Polygon", dir),
    geometry: startingStyle("Geometry", dir),
  };
}

let rasterCache: LayerStyleSpec | undefined;

function readSpec(file: string): LayerStyleSpec {
  const parsed = LayerStyleSpec.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`Invalid starting style ${file}:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** The starting style of a raster layer: one `raster` layer (D-095). */
export function rasterStartingStyle(dir = STYLES_DIR): LayerStyleSpec {
  let spec = dir === STYLES_DIR ? rasterCache : undefined;
  if (!spec) {
    spec = readSpec(`${dir}raster.json`);
    if (dir === STYLES_DIR) rasterCache = spec;
  }
  return structuredClone(spec);
}

/**
 * The starting style of a vector remote layer: the "any geometry" style for
 * each source layer, with `source-layer` set and ids suffixed by it (D-091).
 */
export function remoteVectorStartingStyle(
  sourceLayers: readonly string[],
  dir = STYLES_DIR,
): LayerStyleSpec {
  const base = startingStyle("Geometry", dir);
  if (sourceLayers.length === 0) return base;
  return {
    ...base,
    layers: sourceLayers.flatMap((sourceLayer) =>
      base.layers.map((l) => ({
        ...structuredClone(l),
        id: `${l.id}-${sourceLayer}`,
        "source-layer": sourceLayer,
      })),
    ),
  };
}

/** The value range of a data raster's band (`layers.raster.statistics`, D-103). */
export interface BandRange {
  min: number;
  max: number;
}

/**
 * The starting style of a data raster (D-104): `raster-data.json`, or
 * `raster-elevation.json` for elevation. Their colour-relief stops are
 * fractions of the band's range; with the range they become values
 * (`min + f·(max − min)`), with a first stop at `offset` (just below min,
 * where nodata decodes) that is transparent. Without a range the fractions
 * are kept. The worker writes the same default style when it creates the layer.
 */
export function demStartingStyle(
  options: { elevation: boolean; range?: BandRange | undefined; offset?: number | undefined },
  dir = STYLES_DIR,
): LayerStyleSpec {
  const spec = readSpec(`${dir}${options.elevation ? "raster-elevation" : "raster-data"}.json`);
  const range = options.range;
  if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max)) return spec;
  const min = range.min;
  const span = range.max > min ? range.max - min : 1;
  for (const layer of spec.layers) {
    const paint = layer.paint as Record<string, unknown> | undefined;
    const color = paint?.["color-relief-color"];
    if (!paint || !Array.isArray(color) || color[0] !== "interpolate") continue;
    const head = color.slice(0, 3);
    const stops: unknown[] = [];
    for (let i = 3; i + 1 < color.length; i += 2) {
      const f = color[i];
      stops.push(typeof f === "number" ? min + f * span : f, color[i + 1]);
    }
    const offset = options.offset;
    const nodata =
      offset !== undefined && Number.isFinite(offset) && offset < min
        ? [offset, "rgba(0,0,0,0)"]
        : [];
    paint["color-relief-color"] = [...head, ...nodata, ...stops];
  }
  return spec;
}

/** What the starting style of a layer depends on. */
export interface StartingStyleLayer {
  kind: "vector" | "raster";
  geometryType: string | null;
  remote?: { options: { sourceLayers?: readonly string[] | undefined } } | undefined;
  /** An uploaded raster's build: a dem build gets the data style (D-104). */
  build?:
    | {
        tileEncoding?: "image" | "dem" | null | undefined;
        encoding?: { offset: number } | null | undefined;
      }
    | undefined;
  /** `layers.raster`: its settings and statistics. */
  raster?: Record<string, unknown> | null | undefined;
}

/** A data raster's elevation flag and band range from `layers.raster` (D-103). */
function rasterFacts(raster: Record<string, unknown> | null | undefined): {
  elevation: boolean;
  range: BandRange | undefined;
} {
  const settings = raster?.settings as { elevation?: unknown } | undefined;
  const stats = raster?.statistics as { min?: unknown; max?: unknown } | undefined;
  const range =
    typeof stats?.min === "number" && typeof stats.max === "number"
      ? { min: stats.min, max: stats.max }
      : undefined;
  return { elevation: settings?.elevation === true, range };
}

/** The starting style that fits a layer: raster, remote vector, or by geometry type. */
export function startingStyleFor(layer: StartingStyleLayer, dir = STYLES_DIR): LayerStyleSpec {
  if (layer.kind === "raster" && layer.build?.tileEncoding === "dem") {
    const facts = rasterFacts(layer.raster);
    return demStartingStyle({ ...facts, offset: layer.build.encoding?.offset }, dir);
  }
  if (layer.kind === "raster") return rasterStartingStyle(dir);
  if (layer.remote) return remoteVectorStartingStyle(layer.remote.options.sourceLayers ?? [], dir);
  return startingStyle(layer.geometryType ?? "Geometry", dir);
}
