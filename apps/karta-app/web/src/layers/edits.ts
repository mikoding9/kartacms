/**
 * The edit log of a layer (D-128): `GET /api/layers/:id/edits`, managers only,
 * newest first, paged by an opaque cursor. Types live here until api/types.ts
 * has them.
 */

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
  user: { id: string; name: string; email: string } | null;
  createdAt: string;
  /** Null for an insert. */
  before: EditFeature | null;
  /** Null for a delete. */
  after: EditFeature | null;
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
