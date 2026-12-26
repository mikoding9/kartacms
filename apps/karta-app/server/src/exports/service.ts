/**
 * Exports (D-097 to D-100): one layer written to one download file by the
 * worker. This service checks who may export (`canExport`), turns the
 * request's area and filter into a row rule (D-098), records the export
 * row and its job in one transaction, and enqueues the job after the commit
 * (D-061). Downloads go through a signed URL that names the file, after the
 * rights are checked again (D-100).
 *
 * Permissions are read from the database for each request, not from the
 * catalog cache: a revoked right ends exports and downloads at once.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { describeRowRule, type RowRule } from "@karta/job-types/row-rule";
import { and, count, desc, eq, getTableColumns, gt, inArray, or, type SQL, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import type { CachedLayer, CatalogSnapshot } from "../catalog/cache.js";
import { CRS84, parseCrs } from "../data/crs.js";
import { ParamError } from "../data/params.js";
import type { FeatureQuery } from "../data/query.js";
import type { DataService } from "../data/service.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import type { JobService, JobStatus } from "../jobs/service.js";
import { signedSeconds } from "../keys/use.js";
import { managesWholeUploadSql, readsLayerSql } from "../permissions/managed.js";
import type { PermissionService } from "../permissions/service.js";
import { layerBusy, refuseFieldChange } from "../registry/open-jobs.js";
import { containsPattern, DEFAULT_LIST_LIMIT, type Sort } from "../routes/list-query.js";
import type { Storage } from "../storage/types.js";
import { layerAccess } from "../tiles/access.js";
import { uploadNotFound } from "../uploads/access.js";
import { canExport, isRasterExport, stillCovers } from "./access.js";
import { ExportFilterError, type ExportFilterInput, exportFilterRule } from "./filters.js";

export type ExportFormat = (typeof schema.exportFormat.enumValues)[number];
export const EXPORT_FORMATS = schema.exportFormat.enumValues;

/** What `GET /api/exports` sorts by (D-143). */
export const EXPORT_SORTS = ["created", "filename", "size", "expires", "format"] as const;

export interface ExportFilter {
  /** Everyone's exports; only for admins. */
  all?: boolean | undefined;
  /** Any of these statuses of the export's job (no job counts as failed). */
  status?: readonly JobStatus[] | undefined;
  format?: readonly (typeof EXPORT_FORMATS)[number][] | undefined;
  /** Text in the filename or the layer's title, ignoring case. */
  q?: string | undefined;
  /** Newest first by default; ties go by id. */
  sort?: Sort<(typeof EXPORT_SORTS)[number]> | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

/** File extensions by format (contract: shared names). */
export const EXPORT_EXTENSIONS: Record<ExportFormat, string> = {
  gpkg: "gpkg",
  geojson: "geojson",
  csv: "csv",
  shapefile: "zip",
  flatgeobuf: "fgb",
  kml: "kml",
};

/** Formats that are always WGS84 (D-097). */
const WGS84_ONLY: ReadonlySet<ExportFormat> = new Set(["geojson", "kml"]);

/** Unfinished exports one user may have at a time (D-100). */
export const MAX_UNFINISHED_EXPORTS = 3;

/** An export request (`ExportRequest`), already shaped by the route. */
export interface ExportRequest extends ExportFilterInput {
  format: ExportFormat;
  /** `EPSG:<code>`; WGS84 when absent. */
  crs?: string | null | undefined;
  /** Registered attribute names; null or absent: all of them. */
  attributes?: string[] | null | undefined;
}

export interface ExportJson {
  id: string;
  /** Null once it is deleted, or closed to the caller (D-223). */
  layer: { id: string; slug: string; title: string } | null;
  format: ExportFormat;
  crs: string;
  filters: RowRule | null;
  filtersText: string | null;
  attributes: string[] | null;
  filename: string;
  size: number | null;
  featureCount: number | null;
  status: JobStatus;
  progress: number;
  error: string | null;
  jobId: string | null;
  requestedBy: { id: string; name: string } | null;
  createdAt: Date;
  expiresAt: Date;
  /** The layer's data changed since the export was made (its revision moved on). */
  stale: boolean;
  /** The caller can download it now. */
  downloadable: boolean;
  /** Why a built export can't be downloaded; null when it can, and while there is no file. */
  downloadBlocked: DownloadBlocked | null;
}

/**
 * Why the caller can't download an export that was built. `layer_unavailable` is one answer
 * for a layer that is deleted and one that is closed to the caller, who may not learn which
 * (D-223).
 */
export const DOWNLOAD_BLOCKED = [
  "expired",
  "requester_gone",
  "layer_unavailable",
  "not_allowed",
  "access_changed",
] as const;
export type DownloadBlocked = (typeof DOWNLOAD_BLOCKED)[number];

export interface ExportEstimate {
  /** The planner's estimate of the rows; null when it has none, and under a row rule. */
  estimated: number | null;
  /** With `exact`: the count, under the statement timeout. */
  exact?: number;
  /** KARTA_EXPORT_MAX_FEATURES. */
  limit: number;
  /** The configured extra systems, as `EPSG:<code>` (D-097). */
  extraCrs: string[];
}

type User = Pick<CurrentUser, "id" | "isAdmin" | "teams" | "key">;

export interface ExportService {
  estimate(
    user: User,
    layerId: string,
    request: ExportFilterInput,
    exact: boolean,
  ): Promise<ExportEstimate>;
  create(user: User, layerId: string, request: ExportRequest): Promise<ExportJson>;
  /** A page of the caller's unexpired exports; with `all`, everyone's (admins only). */
  list(user: User, filter?: ExportFilter): Promise<{ exports: ExportJson[]; total: number }>;
  get(user: User, id: string): Promise<ExportJson>;
  cancel(user: User, id: string): Promise<ExportJson>;
  /** Ends downloads at once: the row expires now, and cleanup deletes the file and the row. */
  remove(user: User, id: string): Promise<void>;
  /** A signed URL that names the file, after every check (D-100). */
  downloadUrl(user: User, id: string): Promise<string>;
  /**
   * The original file of an uploaded layer (D-101): for admins, and for a
   * publisher when it is a file of their team and they manage every layer of it.
   */
  originalUploadUrl(user: User, layerId: string): Promise<string>;
  /**
   * The same file from the upload itself (D-198), also when no layer uses it any
   * more. 404 upload_not_found for one the person can't see.
   */
  uploadUrl(user: User, uploadId: string): Promise<string>;
  /**
   * A raster layer's COG, for anyone who may export it (D-105): a signed URL
   * that names the file `<slug>.tif`.
   */
  cogDownloadUrl(user: User, layerId: string): Promise<string>;
}

export interface ExportServiceDeps {
  db: Db;
  jobs: Pick<JobService, "record" | "enqueue" | "cancel">;
  storage: Pick<Storage, "presignGet" | "head">;
  data: Pick<DataService, "estimateRows" | "estimateCount" | "count">;
  catalog: { current(): Promise<Pick<CatalogSnapshot, "layersById">> };
  permissions: Pick<PermissionService, "teamPermissions">;
  settings: {
    ttlHours: number;
    maxFeatures: number;
    /** Lifetime of the download's signed URL (D-080). */
    signedUrlTtlSeconds: number;
    /** KARTA_FEATURES_EXTRA_CRS, offered in the Export dialog (D-097). */
    extraCrs?: readonly number[];
  };
  now?: () => Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EPSG = /^EPSG:(\d{1,9})$/i;
const UNFINISHED: JobStatus[] = ["queued", "running"];

const layerNotFound = (id: string) => notThere("layer", id);
const exportNotFound = (id: string) => notThere("export", id);
const notAllowed = () =>
  new ApiError(403, "export_not_allowed", "You can read this layer but not export it.");
const rightsChanged = () =>
  new ApiError(
    410,
    "export_rights_changed",
    "Your access to this layer's rows changed since this export was made. Export it again.",
  );

/**
 * Whether the caller may still have what the export was made under (D-113,
 * D-166). Exports made before the column existed have null, read as "whole
 * layer": there were no releases before it, so no such export is downloaded
 * under a rule.
 */
function stillAllowed(
  user: { isAdmin: boolean },
  stored: unknown,
  current: RowRule | null,
): boolean {
  // An admin reads every layer whole, so any export is within their rights.
  return user.isAdmin || stillCovers((stored ?? null) as RowRule | null, current);
}

/** Where a raster layer's COG is downloaded, under /api (D-105). */
export function cogDownloadPath(layerId: string): string {
  return `/api/layers/${encodeURIComponent(layerId)}/cog/download`;
}

/** `<layer slug>-<YYYYMMDD>.<ext>`, the date in UTC. */
export function exportFilename(slug: string, format: ExportFormat, at: Date): string {
  const date = at.toISOString().slice(0, 10).replaceAll("-", "");
  return `${slug}-${date}.${EXPORT_EXTENSIONS[format]}`;
}

/** The rule in plain words; null for none, or for a rule that no longer reads. */
function ruleText(rule: unknown): string | null {
  if (rule === null || rule === undefined) return null;
  try {
    return describeRowRule(rule as RowRule);
  } catch {
    return null;
  }
}

export function createExportService(deps: ExportServiceDeps): ExportService {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  /** EPSG codes known to spatial_ref_sys: true or false, looked up once each. */
  const knownCrs = new Map<number, boolean>();
  const wgs84 = parseCrs(CRS84);
  if (!wgs84) throw new Error("CRS84 does not parse.");

  /** The layer, whether the user reads it, and what they may export of it. */
  async function resolve(user: User, layerId: string) {
    const snapshot = await deps.catalog.current();
    const layer = UUID.test(layerId) ? snapshot.layersById.get(layerId) : undefined;
    if (!layer) return { layer: undefined, read: false, access: undefined } as const;
    const permissions = await deps.permissions.teamPermissions(user, [layer]);
    const caller = {
      kind: "token" as const,
      claims: { sub: user.id, teams: user.teams.map((t) => t.id), admin: user.isAdmin },
      expiresAt: new Date(8.64e15),
    };
    const read = layerAccess(caller, layer, undefined, {
      mapsById: new Map(),
      ...permissions,
    }).read;
    return { layer, read, access: canExport(user, layer, permissions) } as const;
  }

  /** The layer and the rule its export must apply; 404, 403 or 409 otherwise. */
  async function exportable(
    user: User,
    layerId: string,
  ): Promise<{ layer: CachedLayer; rule: RowRule | null }> {
    const { layer, read, access } = await resolve(user, layerId);
    // A layer the caller cannot read looks like no layer (D-085).
    if (!layer || !read || !access) throw layerNotFound(layerId);
    // A raster is exported as its COG, with no job (D-105).
    if (isRasterExport(layer)) {
      throw new ApiError(
        409,
        "use_cog_download",
        "A raster layer is exported as its Cloud-Optimized GeoTIFF: download it from the address given.",
        { address: cogDownloadPath(layer.id) },
      );
    }
    if (!access.ok) {
      if (access.reason === "not_exportable") {
        throw new ApiError(
          409,
          "layer_not_exportable",
          "Only vector layers from a table or an upload can be exported.",
        );
      }
      throw notAllowed();
    }
    return { layer, rule: access.rule };
  }

  function filterRule(layer: CachedLayer, request: ExportFilterInput): RowRule | null {
    try {
      return exportFilterRule(layer, request);
    } catch (e) {
      if (e instanceof ExportFilterError) {
        throw new ApiError(400, "invalid_filter", e.message, { errors: e.errors });
      }
      throw e;
    }
  }

  function query(layer: CachedLayer, rule: RowRule | null, filters: RowRule | null): FeatureQuery {
    return {
      layer,
      rowFilter: rule,
      filters: filters ? [filters] : [],
      limit: 1,
      crs: wgs84 as NonNullable<typeof wgs84>,
    };
  }

  /** `EPSG:<code>` known to spatial_ref_sys, as stored; 400 invalid_crs otherwise. */
  async function checkedCrs(format: ExportFormat, crs: string | null | undefined) {
    if (WGS84_ONLY.has(format) || crs === null || crs === undefined) return "EPSG:4326";
    const match = EPSG.exec(crs.trim());
    const code = match?.[1] ? Number(match[1]) : Number.NaN;
    if (!Number.isSafeInteger(code) || code <= 0) {
      throw new ApiError(400, "invalid_crs", "crs must be an EPSG code, as EPSG:<code>.");
    }
    let known = knownCrs.get(code);
    if (known === undefined) {
      const result = await db.execute<{ known: boolean }>(sql`
        select exists (
          select 1 from spatial_ref_sys
          where srid = ${code}::integer and upper(auth_name) = 'EPSG' and auth_srid = srid
        ) as known
      `);
      known = result.rows[0]?.known === true;
      knownCrs.set(code, known);
    }
    if (!known) {
      throw new ApiError(400, "invalid_crs", `EPSG:${code} is not a system PostGIS knows.`);
    }
    return `EPSG:${code}`;
  }

  function checkedAttributes(layer: CachedLayer, names: string[] | null | undefined) {
    if (names === null || names === undefined) return null;
    const registered = new Set(
      layer.attributes.filter((a) => a.name !== layer.geometryColumn).map((a) => a.name),
    );
    const unknown = names.filter((n) => !registered.has(n));
    if (unknown.length > 0) {
      throw new ApiError(400, "invalid_attributes", "Only registered attributes can be exported.", {
        attributes: unknown,
      });
    }
    // In the layer's order, once each.
    const wanted = new Set(names);
    return layer.attributes.filter((a) => wanted.has(a.name)).map((a) => a.name);
  }

  const columns = getTableColumns(schema.exports);

  /**
   * Whether the export's layer is closed to the person by now: all that is left of
   * it is what they asked for and got, not what the layer is called today, nor
   * whether it changed (D-223).
   */
  const closedTo = (user: User): SQL<boolean> =>
    user.isAdmin
      ? sql<boolean>`false`
      : sql<boolean>`(${schema.exports.layerId} is not null
          and not ${readsLayerSql(schema.exports.layerId, user.id)})`;

  /** The file's name, which starts with the layer's slug: `export-<date>.<ext>` for a closed one. */
  const shownFilename = (user: User): SQL<string> =>
    user.isAdmin
      ? sql<string>`${schema.exports.filename}`
      : sql<string>`case when ${closedTo(user)}
          then 'export' || coalesce(substring(${schema.exports.filename} from '-[0-9]{8}[.].*$'), '')
          else ${schema.exports.filename} end`;

  /** Rows with their layer, job and requester, newest first. */
  async function rows(
    user: User,
    where: SQL | undefined,
    page: { order?: SQL[]; limit?: number; offset?: number } = {},
  ) {
    return db
      .select({
        ...columns,
        shownFilename: shownFilename(user),
        closed: closedTo(user),
        layerSlug: schema.layers.slug,
        layerTitle: schema.layers.title,
        currentRevision: schema.layers.revision,
        jobStatus: schema.jobs.status,
        jobProgress: schema.jobs.progress,
        jobError: schema.jobs.error,
        requesterName: schema.users.name,
        // The database's clock decides expiry, as cleanup's does.
        expired: sql<boolean>`${schema.exports.expiresAt} <= now()`,
      })
      .from(schema.exports)
      .leftJoin(schema.layers, eq(schema.layers.id, schema.exports.layerId))
      .leftJoin(schema.jobs, eq(schema.jobs.id, schema.exports.jobId))
      .leftJoin(schema.users, eq(schema.users.id, schema.exports.requestedBy))
      .where(where)
      .orderBy(...(page.order ?? [desc(schema.exports.createdAt), desc(schema.exports.id)]))
      .limit(page.limit ?? DEFAULT_LIST_LIMIT)
      .offset(page.offset ?? 0);
  }
  type Row = Awaited<ReturnType<typeof rows>>[number];

  /** The export JSON for each row, `downloadable` judged for the caller now. */
  async function toJson(user: User, list: Row[]): Promise<ExportJson[]> {
    const snapshot = await deps.catalog.current();
    const layers = [
      ...new Set(list.flatMap((r) => (r.layerId && r.requestedBy ? [r.layerId] : []))),
    ].flatMap((id) => {
      const layer = snapshot.layersById.get(id);
      return layer ? [layer] : [];
    });
    const permissions = await deps.permissions.teamPermissions(user, layers);
    return list.map((r) => {
      const layer = r.layerId ? snapshot.layersById.get(r.layerId) : undefined;
      const status: JobStatus = r.jobStatus ?? "failed";
      const access = layer ? canExport(user, layer, permissions) : undefined;
      // The first that holds. Nothing here says more than `layer` and `expiresAt` already do
      // of a layer that is closed to the caller (D-223).
      const blocked = (): DownloadBlocked | null => {
        if (status !== "succeeded") return null;
        if (r.expired) return "expired";
        if (r.requestedBy === null) return "requester_gone";
        if (!access || r.closed) return "layer_unavailable";
        if (!access.ok) return "not_allowed";
        return stillAllowed(user, r.accessRule, access.rule) ? null : "access_changed";
      };
      const downloadBlocked = blocked();
      const downloadable = status === "succeeded" && downloadBlocked === null;
      return {
        id: r.id,
        layer:
          !r.closed && r.layerId && r.layerSlug && r.layerTitle !== null
            ? { id: r.layerId, slug: r.layerSlug, title: r.layerTitle }
            : null,
        format: r.format,
        crs: r.crs,
        filters: (r.filters ?? null) as RowRule | null,
        filtersText: ruleText(r.filters),
        attributes: r.attributes ?? null,
        filename: r.shownFilename,
        size: r.sizeBytes ?? null,
        featureCount: r.featureCount ?? null,
        status,
        progress: r.jobProgress ?? 0,
        error: r.jobStatus ? (r.jobError ?? null) : "The export's job no longer exists.",
        jobId: r.jobId,
        requestedBy:
          r.requestedBy !== null ? { id: r.requestedBy, name: r.requesterName ?? "" } : null,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        stale: !r.closed && r.currentRevision !== null && r.currentRevision > r.layerRevision,
        downloadable,
        downloadBlocked,
      };
    });
  }

  /** The caller's own export, or any for an admin; expired ones included only when asked. */
  async function own(user: User, id: string, options: { expired?: boolean } = {}) {
    if (!UUID.test(id)) throw exportNotFound(id);
    const [row] = await rows(
      user,
      and(
        eq(schema.exports.id, id),
        user.isAdmin ? undefined : eq(schema.exports.requestedBy, user.id),
        options.expired ? undefined : gt(schema.exports.expiresAt, sql`now()`),
      ),
    );
    if (!row) throw exportNotFound(id);
    return row;
  }

  async function one(user: User, id: string): Promise<ExportJson> {
    const [json] = await toJson(user, [await own(user, id)]);
    if (!json) throw exportNotFound(id);
    return json;
  }

  return {
    async estimate(user, layerId, request, exact) {
      const { layer, rule } = await exportable(user, layerId);
      const filters = filterRule(layer, request);
      const q = query(layer, rule, filters);
      const limit = deps.settings.maxFeatures;
      const extraCrs = (deps.settings.extraCrs ?? []).map((code) => `EPSG:${code}`);
      // Both come from statistics of every row: not for a caller under a row rule (D-223).
      // Without filters the table's own are the better estimate.
      const estimated =
        rule !== null
          ? null
          : ((filters === null ? await deps.data.estimateCount(layer) : null) ??
            (await deps.data.estimateRows(q)));
      if (!exact) return { estimated, limit, extraCrs };
      try {
        return { estimated, exact: await deps.data.count(q), limit, extraCrs };
      } catch (e) {
        if (pgError(e)?.code === "57014") {
          throw new ApiError(
            503,
            "count_timed_out",
            estimated === null
              ? "Counting took too long. Narrow the area or the filters."
              : "Counting took too long; the estimate stands.",
            { estimated, limit },
          );
        }
        // The area, or a shape in the filter, is outside what the layer's system covers.
        if (e instanceof ParamError) throw new ApiError(400, "invalid_filter", e.message);
        throw e;
      }
    },

    async create(user, layerId, request) {
      const { layer, rule } = await exportable(user, layerId);
      const filters = filterRule(layer, request);
      const crs = await checkedCrs(request.format, request.crs);
      const attributes = checkedAttributes(layer, request.attributes);
      const id = randomUUID();
      const filename = exportFilename(layer.slug, request.format, now());
      // The payload's rules, both checked against the layer (D-098, D-099).
      const rules = [rule, filters].filter((r): r is RowRule => r !== null);

      const job = await transact(db, async (tx) => {
        // One request at a time per user, so the limit holds under concurrency.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`karta.exports:${user.id}`}::text, 0))`,
        );
        const [{ n } = { n: 0 }] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.exports)
          .innerJoin(schema.jobs, eq(schema.jobs.id, schema.exports.jobId))
          .where(
            and(
              eq(schema.exports.requestedBy, user.id),
              inArray(schema.jobs.status, UNFINISHED),
              gt(schema.exports.expiresAt, sql`now()`),
            ),
          );
        if (n >= MAX_UNFINISHED_EXPORTS) {
          throw new ApiError(
            409,
            "too_many_exports",
            `At most ${MAX_UNFINISHED_EXPORTS} exports can be unfinished at once. Wait for one to end, or cancel one.`,
          );
        }
        // The revision is read here, never from the catalog (D-044).
        const [current] = await tx
          .select({ revision: schema.layers.revision, attributes: schema.layers.attributes })
          .from(schema.layers)
          .where(eq(schema.layers.id, layer.id))
          // A field change (D-178) holds the row, or sees this export's job after it.
          .for("key share");
        if (!current) throw layerNotFound(layerId);
        await refuseFieldChange(tx, layer.id);
        // The rules, filters and attributes above were checked against the catalog's names.
        const names = (l: { attributes: readonly { name: string }[] }) =>
          l.attributes.map((a) => a.name);
        if (!isDeepStrictEqual(names(current), names(layer))) {
          throw layerBusy("The layer's fields have just been changed. Try again.");
        }
        const recorded = await deps.jobs.record(tx, {
          type: "export",
          payload: { export_id: id, rules: rules as unknown as Record<string, unknown>[] },
          layerId: layer.id,
          createdBy: user.id,
        });
        await tx.insert(schema.exports).values({
          id,
          layerId: layer.id,
          jobId: recorded.id,
          requestedBy: user.id,
          format: request.format,
          crs,
          filters: filters === null ? sql`null` : sql`${JSON.stringify(filters)}::jsonb`,
          // The caller's rule, not the filters: a download needs the same rule (D-113).
          accessRule: rule === null ? sql`null` : sql`${JSON.stringify(rule)}::jsonb`,
          attributes,
          layerRevision: current.revision,
          storageKey: `exports/${id}/${filename}`,
          filename,
          expiresAt: sql`now() + make_interval(hours => ${deps.settings.ttlHours}::integer)`,
        });
        return recorded;
      });
      await deps.jobs.enqueue(job);
      return one(user, id);
    },

    async list(user, filter = {}) {
      const everyone = filter.all === true && user.isAdmin;
      // An export without a job reads as failed (toJson).
      const status = sql`coalesce(${schema.jobs.status}, 'failed')`;
      const where: (SQL | undefined)[] = [
        everyone ? undefined : eq(schema.exports.requestedBy, user.id),
        gt(schema.exports.expiresAt, sql`now()`),
      ];
      if (filter.status?.length) {
        where.push(
          sql`${status} in (${sql.join(
            filter.status.map((s) => sql`${s}`),
            sql`, `,
          )})`,
        );
      }
      if (filter.format?.length) where.push(inArray(schema.exports.format, [...filter.format]));
      if (filter.q) {
        const pattern = containsPattern(filter.q);
        where.push(
          or(
            sql`${shownFilename(user)} ilike ${pattern}`,
            and(sql`${schema.layers.title} ilike ${pattern}`, sql`not ${closedTo(user)}`),
          ),
        );
      }
      const condition = and(...where);
      const sort = filter.sort ?? { field: "created", descending: true };
      const column = {
        created: schema.exports.createdAt,
        filename: shownFilename(user),
        size: schema.exports.sizeBytes,
        expires: schema.exports.expiresAt,
        format: schema.exports.format,
      }[sort.field];
      const direction = sort.descending ? sql`desc nulls last` : sql`asc nulls last`;
      const [list, [counted]] = await Promise.all([
        rows(user, condition, {
          order: [
            sql`${column} ${direction}`,
            sort.descending ? desc(schema.exports.id) : sql`${schema.exports.id}`,
          ],
          limit: filter.limit ?? DEFAULT_LIST_LIMIT,
          offset: filter.offset ?? 0,
        }),
        db
          .select({ total: count() })
          .from(schema.exports)
          .leftJoin(schema.layers, eq(schema.layers.id, schema.exports.layerId))
          .leftJoin(schema.jobs, eq(schema.jobs.id, schema.exports.jobId))
          .where(condition),
      ]);
      return { exports: await toJson(user, list), total: counted?.total ?? 0 };
    },

    get: one,

    async cancel(user, id) {
      const row = await own(user, id);
      if (!row.jobId || !row.jobStatus || !UNFINISHED.includes(row.jobStatus)) {
        throw new ApiError(
          409,
          "export_not_cancellable",
          "Only a queued or running export can be cancelled.",
        );
      }
      await deps.jobs.cancel(row.jobId, "system");
      return one(user, id);
    },

    async remove(user, id) {
      const row = await own(user, id);
      if (row.jobId && row.jobStatus && UNFINISHED.includes(row.jobStatus)) {
        // It may have ended meanwhile; the row expires regardless.
        await deps.jobs.cancel(row.jobId, "system").catch(() => undefined);
      }
      await db
        .update(schema.exports)
        .set({ expiresAt: sql`now()` })
        .where(eq(schema.exports.id, row.id));
    },

    async downloadUrl(user, id) {
      const row = await own(user, id, { expired: true });
      if (row.expired) {
        throw new ApiError(410, "export_expired", "This export has expired or was deleted.");
      }
      if (row.jobStatus !== "succeeded") {
        throw new ApiError(409, "export_not_ready", "This export has no file yet.");
      }
      // Deleting the layer or the user ends downloads at once (D-100).
      if (!row.layerId) {
        throw new ApiError(404, "layer_not_found", "The layer of this export is gone.");
      }
      if (!row.requestedBy) {
        throw new ApiError(404, "user_not_found", "The user who asked for this export is gone.");
      }
      const { access } = await resolve(user, row.layerId);
      if (!access) throw new ApiError(404, "layer_not_found", "The layer of this export is gone.");
      if (!access.ok) throw notAllowed();
      if (!stillAllowed(user, row.accessRule, access.rule)) throw rightsChanged();
      return deps.storage.presignGet(row.storageKey, {
        expiresIn: signedSeconds(user, deps.settings.signedUrlTtlSeconds),
        filename: row.filename,
      });
    },

    async cogDownloadUrl(user, layerId) {
      const { layer, read, access } = await resolve(user, layerId);
      // A layer the caller cannot read looks like no layer (D-085).
      if (!layer || !read || !access) throw layerNotFound(layerId);
      const build = layer.build;
      if (!isRasterExport(layer) || build?.format !== "cog") {
        throw new ApiError(
          404,
          "cog_not_found",
          "Only a raster layer has a Cloud-Optimized GeoTIFF.",
        );
      }
      // The file is the whole raster, so nothing less than the whole layer will do.
      if (!access.ok || access.rule !== null) throw notAllowed();
      return deps.storage.presignGet(build.storageKey, {
        expiresIn: signedSeconds(user, deps.settings.signedUrlTtlSeconds),
        filename: `${layer.slug}.tif`,
      });
    },

    async originalUploadUrl(user, layerId) {
      const [found] = UUID.test(layerId)
        ? await db
            .select({
              sourceType: schema.layers.sourceType,
              storageKey: schema.uploads.storageKey,
              filename: schema.uploads.filename,
              status: schema.uploads.status,
              allowed: user.isAdmin
                ? sql<boolean>`true`
                : managesWholeUploadSql(schema.layers.uploadId, user.id),
            })
            .from(schema.layers)
            .leftJoin(schema.uploads, eq(schema.uploads.id, schema.layers.uploadId))
            .where(eq(schema.layers.id, layerId))
        : [];
      if (!found) throw layerNotFound(layerId);
      if (!found.allowed) {
        throw new ApiError(
          403,
          "manage_required",
          "The original file belongs to another team, or holds other layers you don't manage.",
        );
      }
      if (
        found.sourceType !== "upload" ||
        !found.storageKey ||
        !found.filename ||
        found.status === "pending" ||
        found.status === "aborted" ||
        (await deps.storage.head(found.storageKey)) === null
      ) {
        throw new ApiError(
          404,
          "original_file_not_found",
          "This layer has no original file to download.",
        );
      }
      return deps.storage.presignGet(found.storageKey, {
        expiresIn: signedSeconds(user, deps.settings.signedUrlTtlSeconds),
        filename: found.filename,
      });
    },

    async uploadUrl(user, uploadId) {
      const u = schema.uploads;
      const [found] = UUID.test(uploadId)
        ? await db
            .select({
              storageKey: u.storageKey,
              filename: u.filename,
              status: u.status,
              allowed: user.isAdmin ? sql<boolean>`true` : managesWholeUploadSql(u.id, user.id),
            })
            .from(u)
            .where(
              and(
                eq(u.id, uploadId),
                // A zip of photos (D-190) is nobody's upload to see.
                eq(u.forAttachments, false),
                user.isAdmin
                  ? undefined
                  : inArray(
                      u.teamId,
                      db
                        .select({ id: schema.teamMembers.teamId })
                        .from(schema.teamMembers)
                        .where(eq(schema.teamMembers.userId, user.id)),
                    ),
              ),
            )
        : [];
      if (!found) throw uploadNotFound(uploadId);
      if (!found.allowed) {
        throw new ApiError(
          403,
          "manage_required",
          "The file holds layers you don't manage, so you can't download it.",
        );
      }
      if (
        found.status === "pending" ||
        found.status === "aborted" ||
        (await deps.storage.head(found.storageKey)) === null
      ) {
        throw new ApiError(404, "original_file_not_found", "This upload has no file to download.");
      }
      return deps.storage.presignGet(found.storageKey, {
        expiresIn: signedSeconds(user, deps.settings.signedUrlTtlSeconds),
        filename: found.filename,
      });
    },
  };
}
