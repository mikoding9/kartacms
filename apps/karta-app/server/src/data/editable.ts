/**
 * Which layers can be edited: vector layers with a feature id whose table
 * kartaCMS owns in the data schema (from an upload, D-125), and registered
 * PostGIS tables that an admin has unlocked (D-192). Of the latter only
 * existing rows change, and what hangs off a feature, such as attachments,
 * stays with uploads: those ask `structuralEditBlock`.
 */
import type { CachedLayer } from "../catalog/cache.js";
import { featureIdInfo } from "./query.js";

/**
 * Why a layer cannot be edited now; null when it can. `not_upload` and
 * `no_feature_id` are the layer's shape; `replace_active` lasts while a
 * re-ingest of it is queued or running. Of a registered table: `locked` until
 * an admin unlocks it, `paused` while the table doesn't allow it any more.
 * `has_recipe` while the layer is made from other layers (D-253).
 */
export type EditBlock =
  "not_upload" | "no_feature_id" | "replace_active" | "locked" | "paused" | "has_recipe";

/** What the check reads of a layer. */
export type EditableLayer = Pick<
  CachedLayer,
  | "kind"
  | "sourceType"
  | "sourceSchema"
  | "sourceTable"
  | "geometryColumn"
  | "srid"
  | "featureIdColumn"
  | "primaryKey"
  | "attributes"
>;

/** Why nothing of the layer can be edited as an upload's can: whatever no job changes. */
export function structuralEditBlock(
  layer: EditableLayer,
  dataSchema: string,
): "not_upload" | "no_feature_id" | null {
  if (
    layer.kind !== "vector" ||
    layer.sourceType === "remote" ||
    layer.sourceSchema !== dataSchema ||
    layer.sourceTable === null ||
    layer.geometryColumn === null ||
    layer.srid === null
  ) {
    return "not_upload";
  }
  return featureIdInfo(layer) ? null : "no_feature_id";
}

/** Whether the layer is a table of the user's, outside the data schema. */
export function isRegisteredTable(layer: EditableLayer, dataSchema: string): boolean {
  return (
    layer.kind === "vector" &&
    layer.sourceType === "postgis_table" &&
    layer.sourceSchema !== null &&
    layer.sourceSchema !== dataSchema &&
    layer.sourceTable !== null &&
    layer.geometryColumn !== null &&
    layer.srid !== null
  );
}

/**
 * Why the layer's features can't be changed, from the catalogue alone. Whether
 * a registered table still allows it is in the database: `inspectTables`.
 */
export function featureEditBlock(
  layer: EditableLayer & Pick<CachedLayer, "editing">,
  dataSchema: string,
): Exclude<EditBlock, "replace_active" | "paused" | "has_recipe"> | null {
  if (!isRegisteredTable(layer, dataSchema)) return structuralEditBlock(layer, dataSchema);
  if (!featureIdInfo(layer)) return "no_feature_id";
  return layer.editing?.unlocked ? null : "locked";
}

export const EDIT_BLOCK_MESSAGES: Record<EditBlock, string> = {
  not_upload: "The features of this kind of layer cannot be edited.",
  no_feature_id: "This layer has no feature id, so its features cannot be edited.",
  replace_active: "The layer's data is being replaced. Edit it once that finishes.",
  locked: "This table is locked. An admin can allow changes to its features.",
  has_recipe:
    "This layer is made from other layers, so a change would be lost the next time. Change those layers, or keep this one as it is first.",
  paused: "Editing is paused: the table doesn't allow it any more. An admin can see why.",
};
