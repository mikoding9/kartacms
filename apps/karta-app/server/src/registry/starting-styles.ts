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

/** What the starting style of a layer depends on. */
export interface StartingStyleLayer {
  kind: "vector" | "raster";
  geometryType: string | null;
  remote?: { options: { sourceLayers?: readonly string[] | undefined } } | undefined;
}

/** The starting style that fits a layer: raster, remote vector, or by geometry type. */
export function startingStyleFor(layer: StartingStyleLayer, dir = STYLES_DIR): LayerStyleSpec {
  if (layer.kind === "raster") return rasterStartingStyle(dir);
  if (layer.remote) return remoteVectorStartingStyle(layer.remote.options.sourceLayers ?? [], dir);
  return startingStyle(layer.geometryType ?? "Geometry", dir);
}
