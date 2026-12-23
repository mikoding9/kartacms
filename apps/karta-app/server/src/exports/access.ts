/**
 * Who may export a layer (D-099, D-166), from the layer and the teams'
 * permissions. Exporting is reading in bulk: an admin exports every exportable
 * layer, any signed-in user a public one, and otherwise a team of theirs needs
 * both read and export on the layer. The export holds the union of what those
 * teams read; a team that reads more but may not export adds nothing.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import type { CachedLayer, CatalogSnapshot } from "../catalog/cache.js";
import { canonicalJson } from "../permissions/canonical.js";
import { teamsAccess } from "../tiles/access.js";

/** What the check reads of the layer. */
export type ExportLayer = Pick<
  CachedLayer,
  | "id"
  | "kind"
  | "sourceType"
  | "visibility"
  | "sourceSchema"
  | "sourceTable"
  | "geometryColumn"
  | "srid"
  | "mode"
> & { currentBuildId?: string | null | undefined };

/** What the check reads of the caller. */
export interface ExportUser {
  isAdmin: boolean;
  teams: readonly { id: string }[];
}

export type ExportAccess =
  { ok: true; rule: RowRule | null } | { ok: false; reason: "not_exportable" | "not_allowed" };

/**
 * Whether the layer can be written to a file at all: a vector layer with a
 * source table (D-097), or an uploaded raster with a build, whose COG is
 * downloaded as it is (D-105).
 */
export function isExportable(layer: ExportLayer): boolean {
  if (isRasterExport(layer)) return true;
  return (
    layer.kind === "vector" &&
    layer.sourceType !== "remote" &&
    layer.sourceSchema !== null &&
    layer.sourceTable !== null &&
    layer.geometryColumn !== null &&
    layer.srid !== null
  );
}

/** An uploaded raster: exported as its build's COG only, with no job (D-105). */
export function isRasterExport(
  layer: Pick<ExportLayer, "kind" | "sourceType" | "currentBuildId">,
): boolean {
  return (
    layer.kind === "raster" &&
    layer.sourceType === "upload" &&
    (layer.currentBuildId ?? null) !== null
  );
}

/** Whether the user may export the layer, and the rule the export must apply (D-099). */
export function canExport(
  user: ExportUser,
  layer: ExportLayer,
  snapshot: Pick<CatalogSnapshot, "permissionsByTeam">,
): ExportAccess {
  if (!isExportable(layer)) return { ok: false, reason: "not_exportable" };
  if (user.isAdmin || layer.visibility === "public") return { ok: true, rule: null };
  const access = teamsAccess(
    user.teams.map((t) => t.id),
    layer,
    snapshot,
    "export",
  );
  return access.read ? { ok: true, rule: access.rowFilter } : { ok: false, reason: "not_allowed" };
}

/**
 * Whether two access rules are the same (D-113): a download needs the rule
 * the export was made under. Null and undefined both mean no rule.
 */
export function sameAccessRule(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}
