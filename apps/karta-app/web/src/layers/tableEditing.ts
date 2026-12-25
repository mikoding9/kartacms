/**
 * Changing features of a registered table (D-192, D-193): what the server found in
 * the table, for admins, and the words for why something in it stays as it is.
 */
import type { Layer, TeamRef } from "../api/types.ts";
import { geometryFamily } from "../map/editing.ts";

export interface TableProblem {
  code: string;
  message: string;
}

export interface TableTrigger {
  name: string;
  /** The table it is on: the layer's, or one of its partitions. */
  table: string;
  function: string;
  definition: string;
  /** It came after the unlock. */
  isNew: boolean;
}

/** `GET` and `PUT /api/layers/:id/editing`. */
export interface TableEditing {
  state: "locked" | "unlocked" | "paused";
  /** What rules the table out; empty when it can be unlocked. */
  problems: TableProblem[];
  /** It was unlocked, but the table was dropped and made again. */
  tableReplaced: boolean;
  fields: { name: string; type: string; editable: boolean; reason: string | null }[];
  shape: { editable: boolean; reason: string | null };
  triggers: TableTrigger[];
  /** Karta's login owns the table: only Karta's lock protects it. */
  sharedLogin: boolean;
  /** SQL for the table's owner. */
  grants: { table: string; columns: string };
  /** Who can edit as soon as it is unlocked; `rows`: within a row rule. */
  teams: (TeamRef & { rows: boolean })[];
  unlockedAt: string | null;
  unlockedBy: { id: string; name: string } | null;
  /** What was shown, sent back with the unlock. */
  fingerprint: string;
}

export const tableEditingKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/editing`;

/** Where the admin decides: the section in the layer's Data tab. */
export const EDITING_ANCHOR = "editing";
export const editingSectionHref = (layerId: string) => `/layers/${layerId}/data#${EDITING_ANCHOR}`;

export const isRegisteredTable = (layer: Pick<Layer, "kind" | "sourceType">) =>
  layer.kind === "vector" && layer.sourceType === "postgis_table";

const REASON: Record<string, string> = {
  missing: "not in the table any more",
  feature_id: "identifies the feature",
  primary_key: "part of the table's primary key",
  generated: "worked out by the database",
  identity: "numbered by the database",
  referenced: "other tables refer to it",
  no_grant: "the database owner hasn't allowed changing it",
  mixed_shapes: "the column takes shapes of any kind, or of one the map can't edit",
  has_z: "the shapes have heights, which the map would lose",
  has_m: "the shapes have measured values, which the map would lose",
  no_srid: "the column doesn't name its coordinate system",
};

/** Why a field or the shape is read-only, to go after its name. */
export const reasonText = (reason: string | null): string =>
  (reason !== null && REASON[reason]) || "can't be changed here";

/**
 * Why the shapes can't be changed, for whoever edits; null when they can. The layer
 * says only that they can't: the rest shows in its geometry's type.
 */
export function shapeReadOnlyText(
  layer: Pick<Layer, "editing" | "geometryType" | "srid">,
): string | null {
  if (layer.editing?.shape !== false) return null;
  const family = geometryFamily(layer.geometryType);
  const reason =
    family === null || family === "any"
      ? "mixed_shapes"
      : /m$/i.test(layer.geometryType ?? "")
        ? "has_m"
        : /z$/i.test(layer.geometryType ?? "")
          ? "has_z"
          : !layer.srid
            ? "no_srid"
            : null;
  return reason
    ? `The shape can't be changed here: ${reasonText(reason)}.`
    : "The shape can't be changed here: the table doesn't allow it.";
}
