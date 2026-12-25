/**
 * The edit log (D-128): a layer's, for who manages it, and one feature's own, for
 * whoever may edit it (D-181); both newest first, paged by an opaque cursor. And
 * restoring a feature from it: what a restore would do, then the restore.
 */
import { unstable_serialize } from "swr/infinite";
import type { Item, LayerMode } from "../api/types.ts";

/** A GeoJSON geometry, as the edit log stores it (WGS84). Kept loose: the card only compares it. */
export interface EditGeometry {
  type: string;
  [key: string]: unknown;
}

/** A feature as it was before or after an edit. */
export interface EditFeature {
  type: "Feature";
  id?: string | number | null;
  properties: Record<string, unknown> | null;
  geometry: EditGeometry | null;
}

export type EditAction = "insert" | "update" | "delete";

export interface FeatureEdit {
  id: string;
  featureId: string;
  action: EditAction;
  /** Null once the user is deleted; their edits stay. */
  user: { id: string; name: string /** Only in the layer's history. */; email?: string } | null;
  /**
   * The API key it was saved with, as it was then: kept when the key is gone, null
   * for a session. The prefix is only in the layer's history.
   */
  key: { name: string; prefix?: string } | null;
  createdAt: string;
  /** Null for an insert. */
  before: EditFeature | null;
  /** Null for a delete. */
  after: EditFeature | null;
  /** Why it can't be restored; null when it can. */
  restoreBlock: RestoreBlock | null;
}

export type RestoreBlock = "edit_too_old" | "data_replaced" | "feature_id_changed";

export const RESTORE_BLOCK_REASON: Record<RestoreBlock, string> = {
  edit_too_old: "This edit was made before edits could be restored.",
  data_replaced: "The layer's data was replaced after this edit, so it can't be restored.",
  feature_id_changed:
    "The layer's feature id was changed after this edit, so it can't be restored.",
};

export interface ChangedElsewhere {
  /** Null for the shape, whose `now` and `restored` are null too. */
  field: string | null;
  now: unknown;
  restored: unknown;
}

/** `GET /api/layers/:id/edits/:editId/restore`: what a restore would do now. */
export interface RestorePlan {
  featureId: string;
  action: EditAction;
  laterEdits: number;
  leftOut: string[];
  /** Null when the feature is gone. */
  etag: string | null;
  /**
   * What someone changed outside Karta since, in a registered table (D-193): it stays
   * as it is unless named in the restore. Empty for uploaded layers.
   */
  changedElsewhere: ChangedElsewhere[];
  /** Nothing goes back unless a field of `changedElsewhere` is named. */
  onlyElsewhere: boolean;
}

/** `POST` to the same path. */
export interface RestoreResult {
  /** Null when the feature was removed. */
  item: Item | null;
  /** Where attachments are on: which data the feature is of (D-186). */
  data?: string;
  revision: number;
  leftOut: string[];
}

export interface FeatureEditsPage {
  edits: FeatureEdit[];
  next: string | null;
}

export const EDITS_PAGE_SIZE = 50;

/** The URL of one page; `cursor` is the previous page's `next`. */
export function editsUrl(layerId: string, cursor: string | null = null): string {
  const params = new URLSearchParams({ limit: String(EDITS_PAGE_SIZE) });
  if (cursor) params.set("cursor", cursor);
  return `/api/layers/${encodeURIComponent(layerId)}/edits?${params}`;
}

/** What SWR keeps the layer's history under, all its pages: to load it again after an edit. */
export const editHistoryKey = (layerId: string) => unstable_serialize(() => editsUrl(layerId));

/** A panel is small: one feature's history comes in shorter pages. */
export const FEATURE_EDITS_PAGE_SIZE = 10;

export function featureEditsUrl(
  layerId: string,
  featureId: string | number,
  cursor: string | null = null,
): string {
  const params = new URLSearchParams({ limit: String(FEATURE_EDITS_PAGE_SIZE) });
  if (cursor) params.set("cursor", cursor);
  return `/api/layers/${encodeURIComponent(layerId)}/items/${encodeURIComponent(String(featureId))}/edits?${params}`;
}

/** The same for one feature's history. */
export const featureHistoryKey = (layerId: string, featureId: string | number) =>
  unstable_serialize(() => featureEditsUrl(layerId, featureId));

export const restoreUrl = (layerId: string, editId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/edits/${encodeURIComponent(editId)}/restore`;

/** When the map shows an edit depends on the mode (D-126). */
export function tilesNote(mode: LayerMode): string {
  if (mode === "cached") return "Map tiles update on the next load.";
  if (mode === "published") return "The published tiles update after the rebuild finishes.";
  return "";
}

export function restoredMessage(result: RestoreResult, mode: LayerMode): string {
  const parts = ["Restored."];
  if (result.leftOut.length > 0) parts.push(`Left out: ${result.leftOut.join(", ")}.`);
  const note = tilesNote(mode);
  if (note) parts.push(note);
  return parts.join(" ");
}

export const EDIT_ACTION_LABEL: Record<EditAction, string> = {
  insert: "Added",
  update: "Changed",
  delete: "Deleted",
};

/** One attribute that differs between before and after. */
export interface AttributeChange {
  name: string;
  before: unknown;
  after: unknown;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * What an edit changed: the attributes whose values differ (every attribute
 * of an added or deleted feature that has a value), and whether the geometry
 * changed.
 */
export function describeEdit(edit: Pick<FeatureEdit, "before" | "after">): {
  attributes: AttributeChange[];
  geometryChanged: boolean;
} {
  const before = edit.before?.properties ?? {};
  const after = edit.after?.properties ?? {};
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const attributes = names
    .filter((name) => !same(before[name], after[name]))
    .map((name) => ({ name, before: before[name] ?? null, after: after[name] ?? null }));
  const geometryChanged = !same(edit.before?.geometry, edit.after?.geometry);
  return { attributes, geometryChanged };
}
