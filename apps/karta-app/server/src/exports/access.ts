/**
 * Who may export a layer (D-099), from the layer and the role's permissions.
 * Exporting is reading in bulk: an admin exports every exportable layer, any
 * signed-in user a public one, and otherwise the role needs both read and
 * export on the layer. The read permission's row rule applies to the export
 * in every mode; a rule that no longer fits the layer denies (D-086).
 */
import type { RowRule } from "@karta/job-types/row-rule";
import type { CachedLayer, CatalogSnapshot } from "../catalog/cache.js";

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
> & { currentBuildId?: string | null | undefined };

/** What the check reads of the caller. */
export interface ExportUser {
  roleId: string;
  isAdmin: boolean;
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
  snapshot: Pick<CatalogSnapshot, "permissionsByRole">,
): ExportAccess {
  if (!isExportable(layer)) return { ok: false, reason: "not_exportable" };
  if (user.isAdmin || layer.visibility === "public") return { ok: true, rule: null };
  const permission = snapshot.permissionsByRole.get(user.roleId)?.get(layer.id);
  if (!permission?.export || permission.rowFilter === "invalid") {
    return { ok: false, reason: "not_allowed" };
  }
  return { ok: true, rule: permission.rowFilter };
}

/** JSON with object keys sorted, so two equal rules give the same text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Whether two access rules are the same (D-113): a download needs the rule
 * the export was made under. Null and undefined both mean no rule.
 */
export function sameAccessRule(a: unknown, b: unknown): boolean {
  return canonical(a ?? null) === canonical(b ?? null);
}
