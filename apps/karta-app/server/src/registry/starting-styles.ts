import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** packages/schemas/styles, from src/registry or dist/registry alike. */
const STYLES_DIR = fileURLToPath(
  new URL("../../../../../packages/schemas/styles/", import.meta.url),
);

export type StyleFamily = "point" | "line" | "polygon" | "geometry";

/**
 * A layer's style: MapLibre style layers without source or source-layer, and
 * optional metadata (the visual editor keeps its settings in
 * `metadata["karta:editor"]`, D-062).
 */
export const LayerStyleSpec = z.object({
  layers: z
    .array(
      z
        .object({ id: z.string().min(1), type: z.string().min(1) })
        .catchall(z.unknown())
        .refine((l) => !("source" in l) && !("source-layer" in l), {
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
