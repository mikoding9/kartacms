/**
 * What "Try it with sample data" loads (D-218), from the `sample` folder beside this
 * package: one GeoPackage, and the finished map as JSON. Read when first asked for, and
 * never downloaded.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  LayerInteractionSchema,
  type MapDesign,
  MapDesignSchema,
} from "@karta/job-types/map-design";
import { z } from "zod";
import type { LayerField, MapView } from "../db/schema.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";

const FOLDER = new URL("../../sample/", import.meta.url);
export const SAMPLE_FILE = "sample-data.gpkg";
export const SAMPLE_FILE_PATH = fileURLToPath(new URL(SAMPLE_FILE, FOLDER));

const SampleMapSchema = z.strictObject({
  title: z.string(),
  description: z.string(),
  view: z.custom<MapView>((value) => typeof value === "object" && value !== null),
  /** The first is drawn first, under the others. */
  layers: z.array(
    z.strictObject({
      /** Its table in the file. */
      table: z.string(),
      /** What the layer itself says of its data. Its style stays the one every layer starts with. */
      about: z.strictObject({
        description: z.string(),
        attribution: z.string(),
        licence: z.string(),
        popupTitle: z.string(),
        searchAttributes: z.array(z.string()),
        fields: z.array(
          z.custom<LayerField>((value) => typeof value === "object" && value !== null),
        ),
      }),
      interaction: LayerInteractionSchema,
      style: z.custom<LayerStyleSpec>((value) => typeof value === "object" && value !== null),
    }),
  ),
  design: MapDesignSchema,
});
export type SampleMap = z.infer<typeof SampleMapSchema>;

export async function readSampleMap(): Promise<SampleMap> {
  return SampleMapSchema.parse(JSON.parse(await readFile(new URL("map.json", FOLDER), "utf8")));
}

export const readSampleFile = (): Promise<Uint8Array> => readFile(SAMPLE_FILE_PATH);

/** The worker names a table after the file's, with twelve hex digits of its own (D-181). */
export const tableInFile = (sourceTable: string): string =>
  sourceTable.replace(/_[0-9a-f]{12}$/, "");

/** The design with the layers' ids where it names their tables, as `table:<name>`. */
export function withLayerIds(design: MapDesign, idOf: ReadonlyMap<string, string>): MapDesign {
  const fill = (value: unknown): unknown => {
    if (typeof value === "string" && value.startsWith("table:")) {
      const id = idOf.get(value.slice("table:".length));
      if (id === undefined) throw new Error(`The sample map names no layer: ${value}.`);
      return id;
    }
    if (Array.isArray(value)) return value.map(fill);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
    }
    return value;
  };
  return MapDesignSchema.parse(fill(design));
}
