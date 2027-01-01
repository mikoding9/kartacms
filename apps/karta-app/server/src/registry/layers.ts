import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  countLive,
  type ImportWork,
  importWork,
  refuseImporting,
  unbindAll,
} from "../attachments/data.js";
import type { AuditService } from "../audit/service.js";
import { APP_NAME } from "../brand.js";
import { notifyCatalog } from "../catalog/notify.js";
import { type EditBlock, featureEditBlock, structuralEditBlock } from "../data/editable.js";
import { hasPlainTable, NOT_PLAIN_MESSAGE } from "../data/plain-tables.js";
import { featureIdOf } from "../data/query.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import {
  type DbOrTx,
  type JobJson,
  type JobRow,
  type JobService,
  jobToJson,
} from "../jobs/service.js";
import { type MaybeKeyed, refuseKey } from "../keys/use.js";
import { dropRowRules, type RowRuleDrop, refuseDropByKey } from "../permissions/drop.js";
import {
  lockForChange,
  type Management,
  type Manager,
  makePublicRequired,
  refuseRuleRemoval,
  rowRuleAdminOnly,
  rowRuleNotByKey,
} from "../permissions/manage.js";
import { notPublic } from "../permissions/managed.js";
import { refuseRecipe, stopRecipesOf, withRecipe } from "../recipes/made.js";
import {
  type ColumnAttribute,
  checkFit,
  columnChanges,
  hasMisfit,
  misfitMessage,
  misfitReset,
  type StyleWarning,
  styleWarnings,
} from "./columns.js";
import { RegistryError, type RegistryStatus } from "./errors.js";
import { listSourceTables, type SourceTable } from "./introspect.js";
import { checkKey, type KeyCheck, type KeyCheckResult, keyRepeatsMessage } from "./key-check.js";
import { refuseFieldChange } from "./open-jobs.js";
import { jobSettings, type RasterSettingsInput, rasterSettingsProblems } from "./raster.js";
import { allStartingStyles } from "./starting-styles.js";
import { checkTables, tableEditBlock } from "./table-check.js";
import { type TableSize, tableSizes } from "./table-size.js";

export type Layer = typeof schema.layers.$inferSelect;

export interface RegisterTableInput {
  schema: string;
  table: string;
  /** Needed only when the table has more than one geometry column. */
  geometryColumn?: string | undefined;
  /** Needed only for views and other relations without a primary key. */
  primaryKey?: string | undefined;
  title?: string | undefined;
}

/**
 * Fields that whoever manages the layer can change (D-169). Zoom range changes alter tile contents (rule 4).
 * A switch from live to cached, or to public, removes the layer's row rules
 * only with `dropRowRules` (D-086), and only for an admin. A publisher changes
 * `visibility` through a team that may make its layers public (D-170).
 */
export interface LayerUpdate extends RowRuleDrop {
  title?: string | undefined;
  description?: string | null | undefined;
  attribution?: string | null | undefined;
  licence?: string | null | undefined;
  /** Catalogue metadata (D-122): no revision bump. */
  keywords?: string[] | undefined;
  contact?: string | null | undefined;
  visibility?: "public" | "private" | undefined;
  minZoom?: number | undefined;
  maxZoom?: number | undefined;
  /** `published` is refused: a layer is published by a build (use_publish, D-078). */
  mode?: "live" | "cached" | "published" | undefined;
  /** Seconds, MIN_CACHE_MAX_AGE..MAX_CACHE_MAX_AGE; may be set while live (D-074). */
  cacheMaxAgeSeconds?: number | undefined;
  /**
   * The feature id column (D-089); null: the primary key. Checked against the
   * data service's candidates by the route (src/routes/layers.ts) before this.
   * Tiles keep the integer primary key as MVT id: no revision bump.
   */
  featureIdColumn?: string | null | undefined;
  /** The time attribute `datetime` filters on (D-088), checked by the route; no revision bump. */
  timeAttribute?: string | null | undefined;
  /** Text attributes the viewer searches (D-134), checked by the route; no revision bump. */
  searchAttributes?: string[] | undefined;
  /** How attributes are shown (D-158), checked by the route; replaces the list, no revision bump. */
  fields?: schema.LayerField[] | undefined;
  /** The `fields` as the editor read them: 409 fields_changed when they are others now. */
  previousFields?: readonly unknown[] | undefined;
  /** The attribute that heads popups (D-158), checked by the route; no revision bump. */
  popupTitle?: string | null | undefined;
  /** Photos and PDFs on features (D-186): on or off, and only for people. No revision bump. */
  attachments?: { enabled?: boolean | undefined; private?: boolean | undefined } | undefined;
}

/** A cached layer's maximum age: 1 minute to 30 days, 1 hour by default (D-074). */
export const MIN_CACHE_MAX_AGE = 60;
export const MAX_CACHE_MAX_AGE = 2_592_000;
export const DEFAULT_CACHE_MAX_AGE = 3600;

/** What an admin sees of a layer's tile cache, counted when asked (D-075). */
export interface LayerCacheStats {
  /** All of the layer's rows, of any revision. */
  tiles: number;
  bytes: number;
  /** Rows at the current revision and still fresh; 0 when the layer is not cached. */
  currentTiles: number;
  oldest: string | null;
  newest: string | null;
  /** The newest tile_cache_purge job for this layer. */
  lastPurge: JobJson | null;
}

/** One build of a layer as the API returns it (D-078). */
export interface BuildJson {
  id: string;
  format: "pmtiles" | "cog";
  /** The PMTiles file, or a raster build's COG (D-102). */
  size: number;
  /** A raster build's display tiles (D-102); null for vector builds. */
  tilesSize: number | null;
  tileEncoding: "image" | "dem" | null;
  /** dem only (D-103). */
  encoding: schema.DemEncoding | null;
  minZoom: number;
  maxZoom: number;
  bounds: number[] | null;
  jobId: string | null;
  createdAt: Date;
  supersededAt: Date | null;
}

/** A layer's builds, newest first, and the build job the panel should show. */
export interface LayerBuilds {
  builds: BuildJson[];
  currentBuildId: string | null;
  /**
   * The newest build job of the layer (vector_tile_build, or raster_build for
   * a raster) that is queued or running; else the newest one if it failed or
   * was cancelled after the newest build; else null.
   */
  activeJob: JobJson | null;
}

/** A raster layer's current build, for the layer JSON (D-102, D-103). */
export interface RasterBuildJson {
  id: string;
  tileEncoding: "image" | "dem";
  encoding: schema.DemEncoding | null;
  minZoom: number;
  maxZoom: number;
  /** Bytes of the COG and of the display tiles. */
  sizes: { cog: number; tiles: number | null };
}

/** The build list's length. */
export const BUILD_LIST_LIMIT = 20;
/** The highest maximum zoom an admin may choose for a build, and the default cap (D-078). */
export const MAX_BUILD_ZOOM = 16;
export const DEFAULT_BUILD_MAX_ZOOM = 14;

/** The zoom range a build of this layer may have: min..max for the maximum zoom. */
export function buildZoomLimits(layer: Pick<Layer, "minZoom" | "maxZoom">): {
  min: number;
  max: number;
  default: number;
} {
  const max = Math.min(layer.maxZoom, MAX_BUILD_ZOOM);
  return {
    min: layer.minZoom,
    max,
    default: Math.max(layer.minZoom, Math.min(layer.maxZoom, DEFAULT_BUILD_MAX_ZOOM)),
  };
}

/** An uploaded raster: always published, served by kind (D-105). */
export const isUploadedRaster = (layer: Pick<Layer, "kind" | "sourceType">): boolean =>
  layer.kind === "raster" && layer.sourceType === "upload";

/** The 409 of a mode change or action a raster layer does not have (D-105). */
const rasterAlwaysPublished = () =>
  new RegistryError(
    409,
    "raster_always_published",
    "A raster layer is always published: it has no live or cached mode. Use Reprocess to rebuild it.",
  );

/** Vector layers from a table or an upload can be published, like cached (D-077). */
export const isPublishable = (layer: Pick<Layer, "kind" | "sourceType">): boolean =>
  isCacheable(layer);

/** Vector layers from a table or an upload can be cached (D-074). */
export function isCacheable(layer: Pick<Layer, "kind" | "sourceType">): boolean {
  return (
    layer.kind === "vector" &&
    (layer.sourceType === "postgis_table" || layer.sourceType === "upload")
  );
}

export interface RefreshOptions {
  /** Delete the row rules that no longer fit, and reset the feature-id column and time attribute. */
  allowDroppedColumns?: boolean | undefined;
  /**
   * Also build a published layer again, at the maximum zoom it has now (D-176).
   * A layer in another mode only refreshes: this never publishes one.
   */
  rebuild?: boolean | undefined;
  /** Runs last in the refresh's own transaction, with the build it has recorded. */
  within?: ((tx: DbOrTx, build: JobRow | null) => Promise<void>) | undefined;
}

/** What a refresh changed in the layer's description of its table (D-132). */
export interface RefreshedColumns {
  added: string[];
  removed: string[];
  /** Columns whose type changed. */
  retyped: string[];
  geometryTypeChanged: boolean;
  sridChanged: boolean;
  removedPermissions: { id: string; teamId: string; teamName: string; action: string }[];
  /** `feature_id_column`, `time_attribute`: settings reset to none. */
  reset: string[];
  styleWarnings: StyleWarning[];
}

export interface RefreshResult {
  layer: Layer;
  /** Null for layers without a table: rasters. */
  columns: RefreshedColumns | null;
  /** With `rebuild`: the build of a published layer. */
  build: JobRow | null;
  /**
   * Whether the key of a view still tells its rows apart; null where the database says so
   * (a primary key) and for what is not a registered table. `repeats` is a warning: the
   * layer is refreshed all the same.
   */
  keyCheck: KeyCheck | null;
}

/** Highest zoom kartaCMS serves; matches the WebMercatorQuad matrices it declares. */
export const MAX_ZOOM = 24;

/**
 * `actor` is who asks: they must manage the layer (D-169), which each change
 * checks in its transaction, and are recorded on the jobs it starts. Null is
 * the server itself, with every right; a route always passes its user.
 */
export interface LayerRegistry {
  listSources(): Promise<SourceTable[]>;
  /**
   * A view's key is checked first: 422 key_not_unique when it repeats. `keyCheck` is
   * `not_checked` when that took too long, and null for a table, whose primary key says it.
   */
  registerTableChecked(
    input: RegisterTableInput,
  ): Promise<{ layer: Layer; keyCheck: KeyCheck | null }>;
  /** The same, for who needs only the layer. */
  registerTable(input: RegisterTableInput): Promise<Layer>;
  list(): Promise<Layer[]>;
  get(id: string): Promise<Layer>;
  update(id: string, changes: LayerUpdate, actor: Manager | null): Promise<Layer>;
  /** Puts a public layer in the catalogue, or takes it out (D-208): for admins. */
  setListed(id: string, listed: boolean): Promise<Layer>;
  /**
   * With `uploadId`, only while the layer's data still came from that upload:
   * 409 upload_changed otherwise (D-156). Someone who isn't an admin deletes
   * only layers made from an upload (409 not_uploaded), that no row rule is on
   * and nobody else's map uses (409 layer_in_use with `otherMaps`, D-169).
   * `within` runs in the transaction, with the layer locked, and may refuse.
   * Resolves to the job that drops its table, if it has one.
   */
  remove(
    id: string,
    actor: Manager | null,
    options?: {
      uploadId?: string | undefined;
      within?: ((tx: DbOrTx, layer: Layer) => Promise<void>) | undefined;
    },
  ): Promise<JobRow | undefined>;
  /**
   * The refresh action (D-051). A vector layer read from a table also captures
   * its columns, geometry type, SRID and extent again (D-132): refused when a
   * row rule, the feature-id column or the time attribute no longer fits,
   * unless `allowDroppedColumns` removes them (fail closed). Only an admin
   * removes a row rule: 403 row_rule_admin_only for anyone else.
   */
  refresh(id: string, actor: Manager | null, options?: RefreshOptions): Promise<RefreshResult>;
  /**
   * Builds a published layer again, at the zoom it has, when its last build
   * failed or was cancelled, so that its tiles are older than its data. As the
   * server itself (D-176). Null when there is nothing to do. `within` runs in
   * the transaction that records the build.
   */
  rebuildFailed(
    id: string,
    within: (tx: DbOrTx, build: JobRow) => Promise<void>,
  ): Promise<JobRow | null>;
  cacheStats(id: string): Promise<LayerCacheStats>;
  /**
   * Starts a purge of all of the layer's cached tiles, in any mode. Returns
   * the job, or the purge already queued that covers it (D-076).
   */
  emptyCache(id: string, actor: Manager | null): Promise<JobRow>;
  /**
   * Starts a vector_tile_build of the layer (D-078), or returns the one already
   * queued. `maxZoom` defaults to min(layer max zoom, 14).
   */
  publish(
    id: string,
    options: { maxZoom?: number | undefined } & RowRuleDrop,
    actor: Manager | null,
  ): Promise<JobRow>;
  builds(id: string): Promise<LayerBuilds>;
  /** Current builds of uploaded raster layers, by layer id, for the layer JSON. */
  rasterBuilds(layers: readonly Layer[]): Promise<Map<string, RasterBuildJson>>;
  /**
   * Records a raster_build of an uploaded raster layer with new settings
   * (D-103), checked against its inspection. 409 while one is unfinished.
   */
  reprocess(id: string, settings: RasterSettingsInput, actor: Manager | null): Promise<JobRow>;
  /** The files the layer's data came from, newest first (D-116). */
  files(id: string): Promise<LayerFile[]>;
  /** Whether and how each layer can be edited now, by id (D-125, D-192). */
  editStates(layers: readonly Layer[]): Promise<Map<string, EditState>>;
  /** How large each layer's table is by the planner's figures, by id; none where unknown. */
  tableSizes(layers: readonly Layer[]): Promise<Map<string, TableSize>>;
  /** Of these layers, those on which a team has a row rule. */
  rowRuled(layerIds: readonly string[]): Promise<Set<string>>;
  /** Of these layers, those made from other layers (D-253). */
  made(layerIds: readonly string[]): Promise<Set<string>>;
}

/** What can be done with a layer's features: all of an upload, less of a registered table (D-192). */
export interface Editing {
  add: boolean;
  delete: boolean;
  shape: boolean;
  /** Fields that stay as they are, the feature id included. */
  readOnlyFields: string[];
}

/** Why a layer can't be edited now, or how it can. */
export type EditState = { block: EditBlock; editing: null } | { block: null; editing: Editing };

const WHOLE: Editing = { add: true, delete: true, shape: true, readOnlyFields: [] };

/** The longest file list of a layer. */
export const FILE_LIST_LIMIT = 50;

/** A file a layer's data came from: one succeeded ingest or build job (D-116). */
export interface LayerFile {
  jobId: string;
  type: "vector_ingest" | "raster_build";
  /** load: the first load; replace: a new file; reprocess: the same raster file again. */
  action: "load" | "replace" | "reprocess";
  /** The payload's upload; its name and size are null once the upload is gone. */
  uploadId: string | null;
  filename: string | null;
  size: number | null;
  finishedAt: Date;
  /** The newest entry whose upload is the layer's current one. */
  current: boolean;
}

interface FileJobRow {
  jobId: string;
  type: string;
  payload: unknown;
  finishedAt: Date;
  uploadId: string | null;
  filename: string | null;
  size: number | null;
}

/**
 * Names each job's action from the one before it (oldest first). Rows are
 * newest first; one row more than the list may hold is only "the one before".
 */
export function layerFiles(
  rows: readonly FileJobRow[],
  currentUploadId: string | null,
  limit = FILE_LIST_LIMIT,
): LayerFile[] {
  const files: LayerFile[] = [];
  for (let i = 0; i < Math.min(rows.length, limit); i++) {
    const row = rows[i] as FileJobRow;
    const payload = (row.payload ?? {}) as { layer_id?: unknown; settings?: unknown };
    const previous = rows[i + 1];
    const type = row.type === "raster_build" ? "raster_build" : "vector_ingest";
    let action: LayerFile["action"] = "replace";
    if (!payload.layer_id) action = "load";
    else if (type === "raster_build") {
      // Without the job before it, a reprocess is the one that carries settings.
      const sameFile = previous
        ? previous.uploadId === row.uploadId
        : payload.settings !== undefined;
      if (sameFile) action = "reprocess";
    }
    files.push({
      jobId: row.jobId,
      type,
      action,
      uploadId: row.uploadId,
      filename: row.filename,
      size: row.size,
      finishedAt: row.finishedAt,
      current: false,
    });
  }
  const current = currentUploadId ? files.find((f) => f.uploadId === currentUploadId) : undefined;
  if (current) current.current = true;
  return files;
}

/** The layer no longer has the upload the caller named (D-156). */
export const uploadChanged = () =>
  new ApiError(
    409,
    "upload_changed",
    "The layer's data has been replaced since. Reload and try again.",
  );

const MAX_SLUG = 60;

/** Makes a URL-safe slug: lower case ASCII letters, digits and dashes. */
export function slugify(text: string, fallback = "layer"): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= MAX_SLUG) return slug || fallback;
  // At the end of a word, unless the last one is very long.
  const cut = slug.slice(0, MAX_SLUG + 1);
  const end = cut.lastIndexOf("-");
  return cut.slice(0, end > MAX_SLUG / 2 ? end : MAX_SLUG).replace(/-+$/, "");
}

/** "places" taken → "places-2", and so on. */
export function nextFreeSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** SQLSTATE of the errors karta.register_layer raises; DETAIL holds the code. */
const REGISTRY_SQLSTATE = "KA001";
const REGISTRY_STATUS: Record<string, RegistryStatus> = {
  table_not_found: 422,
  geometry_column_required: 400,
  geometry_column_not_found: 422,
  primary_key_mismatch: 400,
  primary_key_required: 400,
  srid_unknown: 422,
  composite_primary_key: 422,
  primary_key_missing: 422,
  already_registered: 409,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads the layer's table again through karta.describe_source, the one
 * description of a table (D-117), and checks what depends on the old columns
 * (D-132). Deletes the permissions that no longer fit only when allowed; the
 * caller writes the returned values in the same transaction.
 */
async function describeAgain(
  tx: DbOrTx,
  { layer, isAdmin, key }: Management,
  options: RefreshOptions,
): Promise<{ change: RefreshedColumns; values: Partial<typeof schema.layers.$inferInsert> }> {
  let described: {
    geometry_type: string;
    srid: number;
    attributes: ColumnAttribute[] | null;
    extent: number[] | null;
  };
  let families: { old: string; new: string };
  try {
    const result = await tx.execute<typeof described>(sql`
      select geometry_type, srid, attributes, extent
      from karta.describe_source(${layer.sourceSchema}, ${layer.sourceTable}, ${layer.geometryColumn})
    `);
    const row = result.rows[0];
    if (!row) throw new Error("karta.describe_source returned no row.");
    described = row;
    const fam = await tx.execute<{ old: string; new: string }>(
      sql`select karta.style_family(${layer.geometryType}) as old, karta.style_family(${row.geometry_type}) as new`,
    );
    families = fam.rows[0] ?? { old: "", new: "" };
  } catch (e) {
    const pg = pgError(e);
    if (pg?.code === REGISTRY_SQLSTATE) {
      // The table is gone, its geometry column is gone, or the grant was revoked.
      throw new RegistryError(
        409,
        "source_unreadable",
        `${APP_NAME} can no longer read ${layer.sourceSchema}.${layer.sourceTable}: ${pg.message} ` +
          "The database owner grants access (USAGE on the schema, SELECT on the table).",
      );
    }
    throw e;
  }
  if (families.old !== families.new) {
    throw new RegistryError(
      409,
      "geometry_family_changed",
      `The column ${layer.geometryColumn} now holds ${described.geometry_type} geometries; this layer draws ` +
        `${layer.geometryType}. Its styles would no longer draw it: register the table again as a new layer.`,
    );
  }
  const attributes = described.attributes ?? [];
  const rules = await tx
    .select({
      id: schema.permissions.id,
      teamId: schema.permissions.teamId,
      teamName: schema.teams.name,
      action: schema.permissions.action,
      rowFilter: schema.permissions.rowFilter,
    })
    .from(schema.permissions)
    .innerJoin(schema.teams, eq(schema.teams.id, schema.permissions.teamId))
    .where(
      and(
        eq(schema.permissions.layerId, layer.id),
        sql`${schema.permissions.rowFilter} is not null`,
      ),
    )
    .orderBy(schema.permissions.createdAt, schema.permissions.id);
  const misfit = checkFit(layer, rules, attributes);
  // Before the answer that names the teams (D-169).
  if (misfit.permissions.length > 0 && !isAdmin) throw rowRuleAdminOnly();
  if (misfit.permissions.length > 0 && key) throw rowRuleNotByKey();
  if (hasMisfit(misfit) && !options.allowDroppedColumns) {
    throw new ApiError(409, "columns_no_longer_fit", misfitMessage(misfit), {
      missing: misfit.missing,
      permissions: misfit.permissions,
      featureIdColumn: misfit.featureIdColumn,
      timeAttribute: misfit.timeAttribute,
    });
  }
  // Fail closed (D-055, D-117): the team loses the access, it is not widened.
  for (const permission of misfit.permissions) {
    // The others need read (D-099, D-125, D-169): they go with it (D-168).
    await tx
      .delete(schema.permissions)
      .where(
        permission.action === "read"
          ? and(
              eq(schema.permissions.layerId, layer.id),
              eq(schema.permissions.teamId, permission.teamId),
            )
          : eq(schema.permissions.id, permission.id),
      );
    await notifyCatalog(tx, { entity: "permission", id: permission.id, action: "delete" });
  }
  const styles = await tx
    .select({ id: schema.styles.id, name: schema.styles.name, spec: schema.styles.spec })
    .from(schema.styles)
    .where(eq(schema.styles.layerId, layer.id))
    .orderBy(schema.styles.createdAt, schema.styles.id);
  const changes = columnChanges((layer.attributes ?? []) as ColumnAttribute[], attributes);
  return {
    change: {
      ...changes,
      geometryTypeChanged: described.geometry_type !== layer.geometryType,
      sridChanged: described.srid !== layer.srid,
      removedPermissions: misfit.permissions,
      reset: misfitReset(misfit),
      styleWarnings: styleWarnings(styles, attributes),
    },
    values: {
      attributes,
      geometryType: described.geometry_type,
      srid: described.srid,
      extent: described.extent,
      ...(misfit.featureIdColumn ? { featureIdColumn: null } : {}),
      ...(misfit.timeAttribute ? { timeAttribute: null } : {}),
      updatedAt: new Date(),
    },
  };
}

/**
 * Records a tile-cache purge of the layer in the caller's transaction,
 * unless a queued one already covers it (a queued `all` covers `stale`).
 * Enqueue a created job after commit (D-061, D-076).
 */
export async function recordPurge(
  tx: DbOrTx,
  jobs: Pick<JobService, "record">,
  layerId: string,
  scope: "stale" | "all",
  createdBy: string | null,
): Promise<{ job: JobRow; created: boolean }> {
  const [queued] = await tx
    .select()
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, "tile_cache_purge"),
        eq(schema.jobs.status, "queued"),
        eq(schema.jobs.layerId, layerId),
        inArray(
          sql`${schema.jobs.payload}->>'scope'`,
          scope === "stale" ? ["stale", "all"] : ["all"],
        ),
      ),
    )
    .orderBy(desc(schema.jobs.createdAt))
    .limit(1);
  if (queued) return { job: queued, created: false };
  const job = await jobs.record(tx, {
    type: "tile_cache_purge",
    payload: { layer_id: layerId, scope },
    layerId,
    createdBy,
  });
  return { job, created: true };
}

/**
 * Records a vector_tile_build of the layer in the caller's transaction, unless
 * one is already queued: a queued build reads the layer when it runs, so it
 * covers this one (D-078). A running one does not; Hatchet runs them in turn.
 * Enqueue a created job after commit (D-061).
 */
export async function recordBuild(
  tx: DbOrTx,
  jobs: Pick<JobService, "record">,
  layerId: string,
  maxZoom: number,
  createdBy: string | null,
): Promise<{ job: JobRow; created: boolean }> {
  const [queued] = await tx
    .select()
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, "vector_tile_build"),
        eq(schema.jobs.status, "queued"),
        eq(schema.jobs.layerId, layerId),
      ),
    )
    .orderBy(desc(schema.jobs.createdAt))
    .limit(1);
  if (queued) return { job: queued, created: false };
  const job = await jobs.record(tx, {
    type: "vector_tile_build",
    payload: { layer_id: layerId, max_zoom: maxZoom },
    layerId,
    createdBy,
  });
  return { job, created: true };
}

/**
 * Whether what a change says of attachments (D-186) can be so, judged with the
 * feature id it sets.
 * - On, only where features can be edited, and not beside a schedule that loads
 *   a file: a reload would remove them, and can't ask.
 * - Another feature id column would leave them with ids that mean nothing: not
 *   while there are any, and those deleted before can't come back.
 * - Neither that, nor turning them off, while a zip of them is being added (D-190).
 * - An API key never opens them to others (D-172): it turns them on only private.
 */
async function checkAttachments(
  tx: DbOrTx,
  current: Layer,
  changes: LayerUpdate,
  dataSchema: string,
  actor: MaybeKeyed | null,
): Promise<void> {
  const next = {
    ...current,
    ...(changes.featureIdColumn !== undefined ? { featureIdColumn: changes.featureIdColumn } : {}),
  };
  const wanted = changes.attachments;
  if (wanted?.enabled && !(wanted.private ?? current.attachmentsPrivate)) {
    refuseKey(actor, "An API key can turn attachments on only when they are private.");
  }
  if ((wanted?.enabled || wanted?.private) && structuralEditBlock(next, dataSchema)) {
    throw new ApiError(
      409,
      "attachments_not_supported",
      "Only layers loaded from an upload, with a feature id, can have photos and files.",
    );
  }
  if (wanted?.enabled) await refuseRecipe(tx, current.id);
  if (wanted?.enabled && !current.attachmentsEnabled) {
    const [scheduled] = await tx
      .select({ layerId: schema.layerSchedules.layerId })
      .from(schema.layerSchedules)
      .where(
        and(eq(schema.layerSchedules.layerId, current.id), isNotNull(schema.layerSchedules.url)),
      );
    if (scheduled) {
      throw new ApiError(
        409,
        "schedule_set",
        "This layer reloads its data from an address, which would remove the photos and files. Remove the schedule first.",
      );
    }
  }
  if (wanted?.enabled === false && current.attachmentsEnabled) {
    await refuseImporting(tx, current.id);
  }
  if (featureIdOf(next) !== featureIdOf(current)) {
    const count = await countLive(tx, current);
    if (count > 0) {
      throw new ApiError(
        409,
        "attachments_exist",
        "The feature id can't be changed while the layer's features have photos and files: they are bound to it.",
        { count },
      );
    }
    // Its files have their features' ids already (D-190).
    await refuseImporting(tx, current.id);
    await unbindAll(tx, current.id);
  }
}

/** The layers of these ids with a re-ingest (`vector_ingest`) queued or running (D-116). */
export async function layersBeingReplaced(
  tx: DbOrTx,
  layerIds: readonly string[],
): Promise<Set<string>> {
  if (layerIds.length === 0) return new Set();
  const rows = await tx
    .selectDistinct({ layerId: schema.jobs.layerId })
    .from(schema.jobs)
    .where(
      and(
        inArray(schema.jobs.type, ["vector_ingest", "recipe_run"]),
        inArray(schema.jobs.status, ["queued", "running"]),
        inArray(schema.jobs.layerId, [...layerIds]),
      ),
    );
  return new Set(rows.flatMap((r) => (r.layerId ? [r.layerId] : [])));
}

/**
 * The route checks these settings before the layer is locked. A field renamed
 * or removed in between (D-178) must not come back through them.
 */
function assertNamesKnown(layer: Layer, changes: LayerUpdate): void {
  const names = [
    changes.featureIdColumn,
    changes.timeAttribute,
    changes.popupTitle,
    ...(changes.searchAttributes ?? []),
    ...(changes.fields ?? []).map((f) => f.name),
  ];
  const known = new Set(layer.attributes.map((a) => a.name));
  if (names.some((name) => typeof name === "string" && !known.has(name))) {
    throw new RegistryError(
      409,
      "fields_changed",
      "The layer's fields were changed while you were saving. Reload the page and try again.",
    );
  }
}

export function createLayerRegistry(
  db: Db,
  options: {
    dataSchema: string;
    /** Starts the job that drops an upload layer's table (D-049). */
    jobs: Pick<JobService, "record" | "enqueue">;
    /** For the recipes that stop with a deleted layer (D-253), in the same transaction. */
    audit?: Pick<AuditService, "record"> | undefined;
    /** Stops what the imports of a deleted layer had going (D-190); never throws. */
    endImports?: ((work: ImportWork) => Promise<void>) | undefined;
    /** Deletes the picture of a layer that is gone, best effort. */
    dropThumbnail?: ((id: string | null) => Promise<void>) | undefined;
    /** The longest the count of a view's key may take; 3 s by default. */
    keyCheckTimeoutMs?: number | undefined;
  },
): LayerRegistry {
  /** Only where no primary key says that the key is unique: a view and its like. */
  async function checkChosenKey(
    source: SourceTable | undefined,
    column: string | null | undefined,
  ): Promise<{
    at: { schema: string; table: string; column: string };
    result: KeyCheckResult;
  } | null> {
    if (!source || source.primaryKey.length > 0 || !column) return null;
    // A name that isn't a column is register_layer's to refuse.
    if (!source.attributes.some((a) => a.name === column)) return null;
    const at = { schema: source.schema, table: source.table, column };
    return { at, result: await checkKey(db, at, options.keyCheckTimeoutMs) };
  }

  async function get(id: string): Promise<Layer> {
    const [layer] = UUID.test(id)
      ? await db.select().from(schema.layers).where(eq(schema.layers.id, id))
      : [];
    if (!layer) throw notThere("layer", id);
    return layer;
  }

  /** A published layer's build at the maximum zoom it has now; undefined for one in another mode. */
  async function buildAgain(
    tx: DbOrTx,
    layer: Layer,
    createdBy: string | null,
  ): Promise<{ job: JobRow; created: boolean } | undefined> {
    if (layer.mode !== "published" || !isPublishable(layer)) return undefined;
    const [current] = await tx
      .select({ maxZoom: schema.builds.maxZoom })
      .from(schema.builds)
      .where(eq(schema.builds.id, sql`${layer.currentBuildId}::uuid`));
    return current && recordBuild(tx, options.jobs, layer.id, current.maxZoom, createdBy);
  }

  /**
   * A popup asks for attachments only when it knows which data its tiles show
   * (D-186). A build from before builds said so is made again.
   */
  async function buildThatSaysItsTable(tx: DbOrTx, layer: Layer, createdBy: string | null) {
    if (layer.mode !== "published" || !layer.currentBuildId) return undefined;
    const [build] = await tx
      .select({ sourceTable: schema.builds.sourceTable })
      .from(schema.builds)
      .where(eq(schema.builds.id, layer.currentBuildId));
    if (!build || build.sourceTable !== null) return undefined;
    await refuseFieldChange(tx, layer.id);
    return buildAgain(tx, layer, createdBy);
  }

  async function registerTableChecked(
    input: RegisterTableInput,
  ): Promise<{ layer: Layer; keyCheck: KeyCheck | null }> {
    const [source] = await listSourceTables(db, {
      dataSchema: options.dataSchema,
      schema: input.schema,
      table: input.table,
    });
    if (!source) {
      throw new RegistryError(
        422,
        "table_not_found",
        `No table ${input.schema}.${input.table} with a geometry column that ${APP_NAME} can read. ` +
          "The database owner grants access (USAGE on the schema, SELECT on the table).",
      );
    }

    const key = await checkChosenKey(source, input.primaryKey);
    if (key?.result.status === "repeats") {
      throw new RegistryError(422, "key_not_unique", keyRepeatsMessage(key.at, key.result));
    }

    // Everything else is the shared SQL function (D-058), so a layer the
    // worker registers after an ingest is built the same way.
    try {
      const r = await db.execute<{ id: string }>(sql`
        select karta.register_layer(
          'postgis_table', ${source.schema}, ${source.table},
          ${input.geometryColumn ?? null}, ${input.primaryKey ?? null}, ${input.title ?? null},
          ${JSON.stringify(allStartingStyles())}::jsonb
        ) as id
      `);
      const id = r.rows[0]?.id;
      if (!id) throw new Error("karta.register_layer returned no id.");
      return { layer: await get(id), keyCheck: key?.result.status ?? null };
    } catch (e) {
      const err = pgError(e);
      if (err?.code === REGISTRY_SQLSTATE && err.detail) {
        throw new RegistryError(REGISTRY_STATUS[err.detail] ?? 400, err.detail, err.message);
      }
      throw e;
    }
  }

  return {
    async editStates(layers) {
      const result = new Map<string, EditState>();
      const open: string[] = [];
      const unlocked: Layer[] = [];
      for (const l of layers) {
        const block = featureEditBlock(l, options.dataSchema);
        result.set(l.id, block ? { block, editing: null } : { block: null, editing: WHOLE });
        if (block) continue;
        if (l.editing) unlocked.push(l);
        else open.push(l.id);
      }
      for (const id of await layersBeingReplaced(db, open)) {
        result.set(id, { block: "replace_active", editing: null });
      }
      // One look at the catalogs for all of them; none when nothing is unlocked.
      const checks = await checkTables(db, unlocked);
      for (const l of unlocked) {
        const check = checks.get(l.id);
        const block = l.editing ? tableEditBlock(l.editing, check) : "locked";
        result.set(
          l.id,
          block || !check
            ? { block: block ?? "paused", editing: null }
            : {
                block: null,
                editing: {
                  add: false,
                  delete: false,
                  shape: check.shape === null,
                  readOnlyFields: check.fields.filter((f) => f.reason).map((f) => f.name),
                },
              },
        );
      }
      return result;
    },

    tableSizes: (layers) => tableSizes(db, layers),

    async rowRuled(layerIds) {
      if (layerIds.length === 0) return new Set();
      const rows = await db
        .selectDistinct({ layerId: schema.permissions.layerId })
        .from(schema.permissions)
        .where(
          and(
            inArray(schema.permissions.layerId, [...layerIds]),
            isNotNull(schema.permissions.rowFilter),
          ),
        );
      return new Set(rows.map((r) => r.layerId));
    },

    made: (layerIds) => withRecipe(db, layerIds),

    listSources: () => listSourceTables(db, { dataSchema: options.dataSchema }),

    registerTableChecked,
    registerTable: async (input) => (await registerTableChecked(input)).layer,

    list: () => db.select().from(schema.layers).orderBy(desc(schema.layers.createdAt)),

    get,

    async setListed(id, listed) {
      const layer = await get(id);
      return db.transaction(async (tx) => {
        const [changed] = await tx
          .update(schema.layers)
          .set({ listed })
          .where(and(eq(schema.layers.id, layer.id), eq(schema.layers.visibility, "public")))
          .returning();
        if (!changed) throw notPublic("layer");
        await notifyCatalog(tx, { entity: "layer", id: layer.id, action: "update" });
        return changed;
      });
    },

    async update(id, changes, actor) {
      // Refused as a whole, also when it would change nothing (D-172).
      if (changes.visibility !== undefined) {
        refuseKey(actor, "An API key can't make a layer public or private.");
      }
      if (changes.attachments?.private === false) {
        refuseKey(actor, "An API key can't show a layer's private attachments to others.");
      }
      refuseDropByKey(actor, changes);
      const { layer, jobs } = await transact(db, async (tx) => {
        // Locked first, so a row rule added meanwhile is either seen here or
        // refused for the new mode or visibility (D-086), and everything below
        // judges the layer as it is now.
        const management = await lockForChange(tx, actor, id);
        const current = management.layer;
        assertNamesKnown(current, changes);
        if (
          changes.previousFields !== undefined &&
          !isDeepStrictEqual(changes.previousFields, current.fields)
        ) {
          throw new RegistryError(
            409,
            "fields_changed",
            "The field settings were changed since you read them. Load them again, then save.",
          );
        }
        await checkAttachments(tx, current, changes, options.dataSchema, actor);
        const minZoom = changes.minZoom ?? current.minZoom;
        const maxZoom = changes.maxZoom ?? current.maxZoom;
        if (minZoom < 0 || maxZoom > MAX_ZOOM || minZoom > maxZoom) {
          throw new RegistryError(
            400,
            "invalid_zoom_range",
            `The zoom range must satisfy 0 <= minZoom <= maxZoom <= ${MAX_ZOOM}.`,
          );
        }
        const title = changes.title?.trim();
        if (changes.title !== undefined && !title) {
          throw new RegistryError(400, "invalid_title", "The title cannot be empty.");
        }
        if (
          isUploadedRaster(current) &&
          changes.mode !== undefined &&
          changes.mode !== current.mode
        ) {
          throw rasterAlwaysPublished();
        }
        if (changes.mode === "published" && current.mode !== "published") {
          throw new RegistryError(
            400,
            "use_publish",
            "A layer is published by a build: use POST /api/layers/:id/publish.",
          );
        }
        if (changes.mode === "cached" && current.mode !== "cached" && !isCacheable(current)) {
          throw new RegistryError(
            409,
            "mode_not_supported",
            "Only vector layers from a table or an upload can be cached.",
          );
        }
        const maxAge = changes.cacheMaxAgeSeconds;
        if (
          maxAge !== undefined &&
          (!Number.isInteger(maxAge) || maxAge < MIN_CACHE_MAX_AGE || maxAge > MAX_CACHE_MAX_AGE)
        ) {
          throw new RegistryError(
            400,
            "invalid_cache_max_age",
            `The maximum age must be a whole number of seconds from ${MIN_CACHE_MAX_AGE} to ${MAX_CACHE_MAX_AGE}.`,
          );
        }
        const mode = changes.mode ?? current.mode;
        // A cached layer always has a maximum age (D-074); one set while live is kept.
        const cacheMaxAgeSeconds =
          maxAge ??
          current.cacheMaxAgeSeconds ??
          (mode === "cached" ? DEFAULT_CACHE_MAX_AGE : null);
        // The zoom range decides which tiles exist: a new revision, so caches miss (D-051).
        // The mode and the maximum age do not change tile contents (D-074).
        const altersTiles = minZoom !== current.minZoom || maxZoom !== current.maxZoom;
        const leavesPublished = current.mode === "published" && mode !== "published";
        const toPublic = changes.visibility === "public" && current.visibility !== "public";
        const toCached = current.mode === "live" && mode === "cached";
        if (changes.visibility !== undefined && changes.visibility !== current.visibility) {
          // Through a team that manages this very layer (D-170).
          const allowed = management.isAdmin || management.teams.some((t) => t.canMakePublic);
          if (!allowed) throw makePublicRequired();
        }
        if (toPublic || toCached) {
          await refuseRuleRemoval(tx, management);
          await dropRowRules(tx, id, toPublic ? "public" : "cached", changes);
        }
        const [layer] = await tx
          .update(schema.layers)
          .set({
            ...(title !== undefined ? { title } : {}),
            ...(changes.description !== undefined ? { description: changes.description } : {}),
            ...(changes.attribution !== undefined ? { attribution: changes.attribution } : {}),
            ...(changes.licence !== undefined ? { licence: changes.licence } : {}),
            ...(changes.keywords !== undefined ? { keywords: changes.keywords } : {}),
            ...(changes.contact !== undefined ? { contact: changes.contact } : {}),
            ...(changes.visibility !== undefined ? { visibility: changes.visibility } : {}),
            // What an admin opens is listed at once; for the rest, one decides (D-208).
            ...(changes.visibility !== undefined && changes.visibility !== current.visibility
              ? { listed: toPublic && management.isAdmin }
              : {}),
            ...(changes.featureIdColumn !== undefined
              ? { featureIdColumn: changes.featureIdColumn }
              : {}),
            ...(changes.timeAttribute !== undefined
              ? { timeAttribute: changes.timeAttribute }
              : {}),
            ...(changes.searchAttributes !== undefined
              ? { searchAttributes: changes.searchAttributes }
              : {}),
            ...(changes.fields !== undefined ? { fields: changes.fields } : {}),
            ...(changes.popupTitle !== undefined ? { popupTitle: changes.popupTitle } : {}),
            attachmentsEnabled: changes.attachments?.enabled ?? current.attachmentsEnabled,
            attachmentsPrivate: changes.attachments?.private ?? current.attachmentsPrivate,
            minZoom,
            maxZoom,
            mode,
            cacheMaxAgeSeconds,
            // Leaving published mode drops the pointer in the same statement
            // (the table's check ties them together); no revision bump (D-078).
            ...(leavesPublished ? { currentBuildId: null } : {}),
            ...(altersTiles ? { revision: sql`${schema.layers.revision} + 1` } : {}),
          })
          .where(eq(schema.layers.id, id))
          .returning();
        if (!layer) throw notThere("layer", id);
        if (leavesPublished && current.currentBuildId) {
          // Cleanup deletes the file after the grace period (D-081).
          await tx
            .update(schema.builds)
            .set({ supersededAt: sql`now()` })
            .where(
              and(eq(schema.builds.id, current.currentBuildId), isNull(schema.builds.supersededAt)),
            );
        }
        await notifyCatalog(tx, { entity: "layer", id, action: "update" });
        // Old revisions of a cached layer, and every tile of a layer leaving
        // cached mode, only take space now: purge them (D-076).
        const needsPurge =
          (altersTiles && layer.mode === "cached") ||
          (current.mode === "cached" && layer.mode !== "cached");
        const purge = needsPurge
          ? await recordPurge(tx, options.jobs, id, "stale", actor?.id ?? null)
          : undefined;
        const turnedOn = layer.attachmentsEnabled && !current.attachmentsEnabled;
        const build = turnedOn
          ? await buildThatSaysItsTable(tx, layer, actor?.id ?? null)
          : undefined;
        return { layer, jobs: [purge, build] };
      });
      // After commit (D-061). A failure is recorded on the job, which can be retried.
      for (const recorded of jobs) {
        if (recorded?.created) await options.jobs.enqueue(recorded.job);
      }
      return layer;
    },

    async remove(id, actor, { uploadId, within } = {}) {
      const { job, work, thumbnailId } = await transact(db, async (tx) => {
        // Locked and read again: a replace finishing now (D-116) swaps the
        // layer's upload and its table.
        const management = await lockForChange(tx, actor, id);
        const { layer } = management;
        const restricted = actor !== null && !management.isAdmin;
        if (restricted && layer.sourceType !== "upload") {
          throw new RegistryError(
            409,
            "not_uploaded",
            "This layer wasn't made from an upload: only an admin can delete it.",
          );
        }
        // Its row rules go with it: whoever may not remove one may not delete it.
        await refuseRuleRemoval(tx, management);
        if (restricted) {
          // The layer's lock keeps new uses out: a map's row for it needs a share of it.
          const [used] = await tx
            .select({ maps: sql<number>`count(*)::int` })
            .from(schema.mapLayers)
            .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
            .where(
              and(
                eq(schema.mapLayers.layerId, layer.id),
                sql`${schema.maps.ownerId} is distinct from ${actor.id}::uuid`,
              ),
            );
          const otherMaps = used?.maps ?? 0;
          if (otherMaps > 0) {
            // How many, never which: they may not be able to open them.
            throw new ApiError(
              409,
              "layer_in_use",
              `Other people's maps use this layer (${otherMaps}): only an admin can delete it.`,
              { otherMaps },
            );
          }
        }
        if (uploadId !== undefined && layer.uploadId !== uploadId) throw uploadChanged();
        await within?.(tx, layer);
        if (uploadId === undefined && layer.uploadId !== null) {
          // The person keeps the file: from now on it is an upload like any
          // other, not one that maintenance deletes with its schedule (D-176).
          await tx
            .update(schema.uploads)
            .set({ scheduleLayerId: null })
            .where(
              and(eq(schema.uploads.id, layer.uploadId), isNotNull(schema.uploads.scheduleLayerId)),
            );
        }
        // The layer's builds outlive it (their layer_id becomes null), superseded
        // now: cleanup removes the files only after the grace period from this
        // moment, when no replica or signed URL can still reach them (D-081).
        await tx
          .update(schema.builds)
          .set({ supersededAt: sql`now()` })
          .where(and(eq(schema.builds.layerId, id), isNull(schema.builds.supersededAt)));
        // Its imports go with it, but not their jobs and zips.
        const work = await importWork(tx, { layerId: layer.id });
        // The layers made from it keep their data, and are made no more (D-253).
        await stopRecipesOf(tx, layer.id, "source_gone", options.audit);
        await tx.delete(schema.layers).where(eq(schema.layers.id, id));
        await notifyCatalog(tx, { entity: "layer", id, action: "delete" });
        // Only a table in the data schema is ever dropped. For anything else only
        // kartaCMS's records go; the source table is never touched (rule 1).
        if (
          layer.sourceType !== "upload" ||
          layer.sourceSchema !== options.dataSchema ||
          layer.sourceTable === null
        ) {
          return { job: undefined, work, thumbnailId: layer.thumbnailId };
        }
        // An upload layer owns its table in the data schema; the worker drops it
        // (D-049). Recording the job in the same transaction means the table is
        // never orphaned without a job saying so.
        const job = await options.jobs.record(tx, {
          type: "drop_uploaded_table",
          payload: { table: layer.sourceTable },
          uploadId: layer.uploadId,
          createdBy: actor?.id ?? null,
        });
        return { job, work, thumbnailId: layer.thumbnailId };
      });
      // After commit (D-061). A failure is recorded on the job, which can be retried.
      const drop = job && (await options.jobs.enqueue(job));
      await options.endImports?.(work);
      await options.dropThumbnail?.(thumbnailId);
      return drop;
    },

    async refresh(id, actor, refreshOptions = {}) {
      // The refresh action (D-051): a new revision, so every cache key changes.
      const { layer, purge, columns, build } = await transact(db, async (tx) => {
        const management = await lockForChange(tx, actor, id);
        if (management.layer.sourceType === "remote") {
          throw new RegistryError(
            409,
            "not_refreshable",
            "A remote layer's data is not in Karta: there is nothing to refresh.",
          );
        }
        let columns: RefreshedColumns | null = null;
        let set: Partial<typeof schema.layers.$inferInsert> = {};
        if (management.layer.kind === "vector") {
          if (!(await hasPlainTable(tx, management.layer, options.dataSchema))) {
            throw new RegistryError(409, "source_unreadable", NOT_PLAIN_MESSAGE);
          }
          const { change, values } = await describeAgain(tx, management, refreshOptions);
          columns = change;
          set = values;
        }
        const [layer] = await tx
          .update(schema.layers)
          .set({ ...set, revision: sql`${schema.layers.revision} + 1` })
          .where(eq(schema.layers.id, id))
          .returning();
        if (!layer) throw notThere("layer", id);
        await notifyCatalog(tx, { entity: "layer", id, action: "update" });
        // The tiles of the old revision are never served again (D-076).
        const purge =
          layer.mode === "cached"
            ? await recordPurge(tx, options.jobs, id, "stale", actor?.id ?? null)
            : undefined;
        const build = refreshOptions.rebuild
          ? await buildAgain(tx, layer, actor?.id ?? null)
          : undefined;
        await refreshOptions.within?.(tx, build?.job ?? null);
        return { layer, purge, columns, build };
      });
      if (purge?.created) await options.jobs.enqueue(purge.job);
      const built = build?.created ? await options.jobs.enqueue(build.job) : build?.job;
      // After the refresh, and never in its way: a key that repeats now is a warning.
      const registered =
        layer.kind === "vector" &&
        layer.sourceType === "postgis_table" &&
        layer.sourceSchema !== null &&
        layer.sourceTable !== null &&
        layer.sourceSchema !== options.dataSchema;
      let keyCheck: KeyCheck | null = null;
      if (registered) {
        try {
          const [source] = await listSourceTables(db, {
            dataSchema: options.dataSchema,
            schema: layer.sourceSchema ?? "",
            table: layer.sourceTable ?? "",
          });
          keyCheck = (await checkChosenKey(source, layer.primaryKey))?.result.status ?? null;
        } catch (e) {
          // The refresh is done: what fails here must not undo its answer.
          if (!pgError(e)) throw e;
          keyCheck = "not_checked";
        }
      }
      return { layer, columns, build: built ?? null, keyCheck };
    },

    async rebuildFailed(id, within) {
      const build = await transact(db, async (tx) => {
        const { layer } = await lockForChange(tx, null, id);
        const [last] = await tx
          .select({ status: schema.jobs.status })
          .from(schema.jobs)
          .where(and(eq(schema.jobs.type, "vector_tile_build"), eq(schema.jobs.layerId, id)))
          .orderBy(desc(schema.jobs.createdAt), desc(schema.jobs.id))
          .limit(1);
        if (last?.status !== "failed" && last?.status !== "cancelled") return undefined;
        const again = await buildAgain(tx, layer, null);
        if (again) await within(tx, again.job);
        return again;
      });
      if (!build) return null;
      return build.created ? await options.jobs.enqueue(build.job) : build.job;
    },

    async cacheStats(id) {
      await get(id);
      // Counted from the table on demand, under the pool's statement_timeout (D-075).
      const result = await db.execute<{
        tiles: number;
        bytes: string | number;
        current_tiles: number;
        oldest: Date | null;
        newest: Date | null;
      }>(sql`
        select count(c.layer_id)::integer as tiles,
          coalesce(sum(octet_length(c.gzipped)), 0)::bigint as bytes,
          (count(c.layer_id) filter (
            where l.mode = 'cached' and c.revision = l.revision
              and c.created_at > now() - make_interval(secs => l.cache_max_age_seconds)
          ))::integer as current_tiles,
          min(c.created_at) as oldest, max(c.created_at) as newest
        from karta.layers l
        left join karta.tile_cache c on c.layer_id = l.id
        where l.id = ${id}::uuid
      `);
      const row = result.rows[0];
      const [lastPurge] = await db
        .select()
        .from(schema.jobs)
        .where(and(eq(schema.jobs.type, "tile_cache_purge"), eq(schema.jobs.layerId, id)))
        .orderBy(desc(schema.jobs.createdAt), desc(schema.jobs.id))
        .limit(1);
      const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
      return {
        tiles: row?.tiles ?? 0,
        bytes: Number(row?.bytes ?? 0),
        currentTiles: row?.current_tiles ?? 0,
        oldest: iso(row?.oldest),
        newest: iso(row?.newest),
        lastPurge: lastPurge ? jobToJson(lastPurge) : null,
      };
    },

    async emptyCache(id, actor) {
      const { job, created } = await transact(db, async (tx) => {
        const { layer } = await lockForChange(tx, actor, id);
        // A raster's tiles are in its build, never in the tile cache (D-105).
        if (isUploadedRaster(layer)) throw rasterAlwaysPublished();
        return recordPurge(tx, options.jobs, id, "all", actor?.id ?? null);
      });
      return created ? options.jobs.enqueue(job) : job;
    },

    async publish(id, publishOptions, actor) {
      refuseDropByKey(actor, publishOptions);
      const { job, created } = await transact(db, async (tx) => {
        // The lock also serialises publishes of the layer, so two at once record one job.
        const management = await lockForChange(tx, actor, id);
        const { layer } = management;
        if (isUploadedRaster(layer)) throw rasterAlwaysPublished();
        if (!isPublishable(layer)) {
          throw new RegistryError(
            409,
            "mode_not_supported",
            "Only vector layers from a table or an upload can be published.",
          );
        }
        const limits = buildZoomLimits(layer);
        const maxZoom = publishOptions.maxZoom ?? limits.default;
        if (!Number.isInteger(maxZoom) || maxZoom < limits.min || maxZoom > limits.max) {
          throw new RegistryError(
            400,
            "invalid_max_zoom",
            limits.min > limits.max
              ? `This layer cannot be published: its minimum zoom is above ${MAX_BUILD_ZOOM}.`
              : `The maximum zoom must be a whole number from ${limits.min} to ${limits.max}.`,
          );
        }
        // A field change renames or drops columns the build reads (D-178).
        await refuseFieldChange(tx, id);
        // A published file is read whole: the rules go now, with the request
        // that starts the build. A build that fails leaves the layer live
        // without them, so access stays narrower (D-086).
        await refuseRuleRemoval(tx, management);
        await dropRowRules(tx, id, "cached", publishOptions);
        // A queued build will read the layer when it runs: return it (D-078).
        return recordBuild(tx, options.jobs, id, maxZoom, actor?.id ?? null);
      });
      // After commit (D-061). A failure is recorded on the job, which can be retried.
      return created ? options.jobs.enqueue(job) : job;
    },

    async builds(id) {
      const layer = await get(id);
      const rows = await db
        .select()
        .from(schema.builds)
        .where(eq(schema.builds.layerId, id))
        .orderBy(desc(schema.builds.createdAt), desc(schema.builds.id))
        .limit(BUILD_LIST_LIMIT);
      const jobType = isUploadedRaster(layer) ? "raster_build" : "vector_tile_build";
      const buildJobs = and(eq(schema.jobs.type, jobType), eq(schema.jobs.layerId, id));
      const [running] = await db
        .select()
        .from(schema.jobs)
        .where(and(buildJobs, inArray(schema.jobs.status, ["queued", "running"])))
        .orderBy(desc(schema.jobs.createdAt), desc(schema.jobs.id))
        .limit(1);
      let activeJob: JobRow | undefined = running;
      if (!activeJob) {
        const [newest] = await db
          .select()
          .from(schema.jobs)
          .where(buildJobs)
          .orderBy(desc(schema.jobs.createdAt), desc(schema.jobs.id))
          .limit(1);
        const newestBuild = rows[0];
        const ended = newest ? (newest.finishedAt ?? newest.createdAt) : undefined;
        if (
          newest &&
          ended &&
          (newest.status === "failed" || newest.status === "cancelled") &&
          (!newestBuild || ended > newestBuild.createdAt)
        ) {
          activeJob = newest;
        }
      }
      return {
        builds: rows.map((b) => ({
          id: b.id,
          format: b.format,
          size: b.size,
          tilesSize: b.tilesSize,
          tileEncoding: b.tileEncoding,
          encoding: b.encoding,
          minZoom: b.minZoom,
          maxZoom: b.maxZoom,
          bounds: b.bounds,
          jobId: b.jobId,
          createdAt: b.createdAt,
          supersededAt: b.supersededAt,
        })),
        currentBuildId: layer.currentBuildId,
        activeJob: activeJob ? jobToJson(activeJob) : null,
      };
    },

    async rasterBuilds(layers) {
      const ids = layers.flatMap((l) =>
        isUploadedRaster(l) && l.currentBuildId ? [l.currentBuildId] : [],
      );
      if (ids.length === 0) return new Map();
      const rows = await db
        .select({
          id: schema.builds.id,
          layerId: schema.builds.layerId,
          size: schema.builds.size,
          tilesSize: schema.builds.tilesSize,
          tileEncoding: schema.builds.tileEncoding,
          encoding: schema.builds.encoding,
          minZoom: schema.builds.minZoom,
          maxZoom: schema.builds.maxZoom,
        })
        .from(schema.builds)
        .where(inArray(schema.builds.id, ids));
      const result = new Map<string, RasterBuildJson>();
      for (const b of rows) {
        if (!b.layerId || !b.tileEncoding) continue;
        result.set(b.layerId, {
          id: b.id,
          tileEncoding: b.tileEncoding,
          encoding: b.encoding ?? null,
          minZoom: b.minZoom,
          maxZoom: b.maxZoom,
          sizes: { cog: b.size, tiles: b.tilesSize ?? null },
        });
      }
      return result;
    },

    async reprocess(id, settings, actor) {
      const job = await transact(db, async (tx) => {
        // The lock also serialises reprocesses of the layer, so two at once record one job.
        const { layer } = await lockForChange(tx, actor, id);
        if (!isUploadedRaster(layer)) {
          throw new RegistryError(
            409,
            "layer_not_raster",
            "Only an uploaded raster layer can be reprocessed.",
          );
        }
        const problems = rasterSettingsProblems(settings, layer.raster);
        if (problems.length > 0) {
          throw new ApiError(
            400,
            "invalid_settings",
            `The settings do not fit this raster:\n${problems.map((p) => `- ${p}`).join("\n")}`,
            { problems },
          );
        }
        if (!layer.uploadId) {
          throw new RegistryError(
            409,
            "no_upload",
            "The raster's upload is gone, so it cannot be processed again.",
          );
        }
        const [unfinished] = await tx
          .select({ id: schema.jobs.id })
          .from(schema.jobs)
          .where(
            and(
              eq(schema.jobs.type, "raster_build"),
              eq(schema.jobs.layerId, id),
              inArray(schema.jobs.status, ["queued", "running"]),
            ),
          )
          .limit(1);
        if (unfinished) {
          throw new RegistryError(
            409,
            "build_active",
            "A build of this raster is queued or running. Wait until it ends.",
          );
        }
        return options.jobs.record(tx, {
          type: "raster_build",
          payload: { upload_id: layer.uploadId, layer_id: id, settings: jobSettings(settings) },
          layerId: id,
          uploadId: layer.uploadId,
          createdBy: actor?.id ?? null,
        });
      });
      // After commit (D-061). A failure is recorded on the job, which can be retried.
      return options.jobs.enqueue(job);
    },

    async files(id) {
      const layer = await get(id);
      // A multi-table first load links only its first layer through layer_id;
      // the others are in its result's layer_ids.
      const result = await db.execute<{
        job_id: string;
        type: string;
        payload: unknown;
        finished_at: Date | string;
        upload_id: string | null;
        filename: string | null;
        size: string | number | null;
      }>(sql`
        select j.id as job_id, j.type, j.payload,
               coalesce(j.finished_at, j.updated_at) as finished_at,
               j.payload ->> 'upload_id' as upload_id, u.filename, u.size
          from karta.jobs j
          left join karta.uploads u on u.id::text = j.payload ->> 'upload_id'
         where j.status = 'succeeded'
           and j.type in ('vector_ingest', 'raster_build')
           and (j.layer_id = ${id}
                or coalesce(j.result -> 'layer_ids', '[]'::jsonb) @> jsonb_build_array(${id}::text))
         order by coalesce(j.finished_at, j.updated_at) desc, j.created_at desc, j.id desc
         limit ${FILE_LIST_LIMIT + 1}`);
      return layerFiles(
        result.rows.map((r) => ({
          jobId: r.job_id,
          type: r.type,
          payload: r.payload,
          finishedAt: new Date(r.finished_at),
          uploadId: r.upload_id,
          filename: r.filename,
          size: r.size === null ? null : Number(r.size),
        })),
        layer.uploadId,
      );
    },
  };
}
