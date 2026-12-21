/**
 * Raster settings (D-103) as an admin sends them for a reprocess, checked
 * against the inspection the worker stored in `layers.raster`. The shape is
 * `RasterSettings` of packages/schemas/jobs/raster_build.schema.json.
 */
import type { RasterSettings as RasterSettingsType } from "@karta/job-types";
import { z } from "zod";

/** `RasterSettings`, strictly: what the job schema allows, nothing more. */
export const RasterSettings = z.strictObject({
  kind: z.enum(["imagery", "data", "multiband"]),
  elevation: z.boolean().optional(),
  /** data only: class codes, never blended (nearest). Not with elevation. */
  categorical: z.boolean().optional(),
  band: z.number().int().min(1).optional(),
  bands: z
    .tuple([z.number().int().min(1), z.number().int().min(1), z.number().int().min(1)])
    .optional(),
  stretch: z.enum(["minmax", "percent"]).optional(),
  nodata: z.number().refine(Number.isFinite, "must be a finite number").nullable().optional(),
});
export type RasterSettingsInput = z.infer<typeof RasterSettings>;

/** The settings as the job payload holds them: absent keys left out, not undefined. */
export function jobSettings(input: RasterSettingsInput): RasterSettingsType {
  return Object.fromEntries(
    Object.entries(input).filter(([, v]) => v !== undefined),
  ) as unknown as RasterSettingsType;
}

/** One band as the worker's inspection describes it (contract: `layers.raster`). */
interface InspectedBand {
  index?: unknown;
  type?: unknown;
  hasColorTable?: unknown;
}

/** GDAL data types that hold one real number per pixel: what a data raster can encode. */
const NUMERIC_TYPES = new Set([
  "Byte",
  "Int8",
  "UInt16",
  "Int16",
  "UInt32",
  "Int32",
  "UInt64",
  "Int64",
  "Float16",
  "Float32",
  "Float64",
]);

/** The inspected bands of `layers.raster`, or undefined when it has none. */
export function inspectedBands(raster: unknown): InspectedBand[] | undefined {
  if (typeof raster !== "object" || raster === null) return undefined;
  const inspection = (raster as { inspection?: unknown }).inspection;
  if (typeof inspection !== "object" || inspection === null) return undefined;
  const bands = (inspection as { bands?: unknown }).bands;
  return Array.isArray(bands) ? (bands as InspectedBand[]) : undefined;
}

/**
 * Why the settings do not fit the raster; empty when they do. Bands must
 * exist; a data raster needs a numeric band; options belong to their kind.
 */
export function rasterSettingsProblems(settings: RasterSettingsInput, raster: unknown): string[] {
  const bands = inspectedBands(raster);
  if (!bands || bands.length === 0) {
    return ["The raster has no inspection to check the settings against; upload it again."];
  }
  const problems: string[] = [];
  const count = bands.length;
  const inRange = (b: number) => b >= 1 && b <= count;
  const { kind } = settings;
  if (kind !== "data") {
    if (settings.band !== undefined) problems.push("band: only a data raster has one band.");
    if (settings.elevation !== undefined) problems.push("elevation: only for a data raster.");
    if (settings.categorical !== undefined) {
      problems.push("categorical: only for a data raster.");
    }
  }
  if (kind !== "multiband") {
    if (settings.bands !== undefined) problems.push("bands: only a multiband raster picks bands.");
    if (settings.stretch !== undefined) problems.push("stretch: only for a multiband raster.");
  }
  if (kind === "data" && settings.elevation === true && settings.categorical === true) {
    problems.push("categorical: a raster cannot be both elevation and categories.");
  }
  if (kind === "data") {
    const band = settings.band ?? 1;
    if (!inRange(band)) {
      problems.push(`band: the raster has ${count} band${count === 1 ? "" : "s"}; got ${band}.`);
    } else {
      const type = bands[band - 1]?.type;
      if (typeof type !== "string" || !NUMERIC_TYPES.has(type)) {
        problems.push(
          `band: band ${band} is ${String(type ?? "of an unknown type")}; a data raster needs a numeric band.`,
        );
      }
    }
  }
  if (kind === "multiband") {
    if (!settings.bands)
      problems.push("bands: a multiband raster needs three bands, red, green and blue.");
    else {
      const out = settings.bands.filter((b) => !inRange(b));
      if (out.length > 0) {
        problems.push(`bands: the raster has ${count} bands; got ${out.join(", ")}.`);
      }
    }
  }
  if (kind === "imagery") {
    const palette = count === 1 && bands[0]?.hasColorTable === true;
    if (count < 3 && !palette) {
      problems.push(
        `kind: imagery needs 3 or 4 bands, or one band with a colour table; the raster has ${count}.`,
      );
    }
  }
  return problems;
}
