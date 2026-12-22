/**
 * Which layers can be edited (D-125): vector layers whose table kartaCMS owns
 * in the data schema (from an upload, D-048), with a feature id. Registered
 * PostGIS tables stay read-only (rule 1).
 */
import type { CachedLayer } from "../catalog/cache.js";
import { featureIdInfo } from "./query.js";

/**
 * Why a layer cannot be edited now; null when it can. `not_upload` and
 * `no_feature_id` are the layer's shape; `replace_active` lasts while a
 * re-ingest of it is queued or running.
 */
export type EditBlock = "not_upload" | "no_feature_id" | "replace_active";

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

/** The structural part of `EditBlock`: whatever no job changes. */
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

export const EDIT_BLOCK_MESSAGES: Record<EditBlock, string> = {
  not_upload: "Only layers loaded from an upload can be edited.",
  no_feature_id: "This layer has no feature id, so its features cannot be edited.",
  replace_active: "The layer's data is being replaced. Edit it once that finishes.",
};
