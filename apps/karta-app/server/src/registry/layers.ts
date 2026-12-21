import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { DatabaseError } from "pg";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import {
  type DbOrTx,
  type JobJson,
  type JobRow,
  type JobService,
  jobToJson,
} from "../jobs/service.js";
import { RegistryError, type RegistryStatus } from "./errors.js";
import { listSourceTables, type SourceTable } from "./introspect.js";
import { allStartingStyles } from "./starting-styles.js";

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

/** Fields an admin can change. Zoom range changes alter tile contents (rule 4). */
export interface LayerUpdate {
  title?: string | undefined;
  description?: string | null | undefined;
  attribution?: string | null | undefined;
  licence?: string | null | undefined;
  visibility?: "public" | "private" | undefined;
  minZoom?: number | undefined;
  maxZoom?: number | undefined;
  /** `published` is refused until published mode arrives (mode_not_available). */
  mode?: "live" | "cached" | "published" | undefined;
  /** Seconds, MIN_CACHE_MAX_AGE..MAX_CACHE_MAX_AGE; may be set while live (D-074). */
  cacheMaxAgeSeconds?: number | undefined;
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

/** Vector layers from a table or an upload can be cached (D-074). */
export function isCacheable(layer: Pick<Layer, "kind" | "sourceType">): boolean {
  return (
    layer.kind === "vector" &&
    (layer.sourceType === "postgis_table" || layer.sourceType === "upload")
  );
}

/** Highest zoom kartaCMS serves; matches the WebMercatorQuad matrices it declares. */
export const MAX_ZOOM = 24;

export interface LayerRegistry {
  listSources(): Promise<SourceTable[]>;
  registerTable(input: RegisterTableInput): Promise<Layer>;
  list(): Promise<Layer[]>;
  get(id: string): Promise<Layer>;
  /** userId: who asked, recorded on a tile-cache purge the change starts. */
  update(id: string, changes: LayerUpdate, userId?: string | null): Promise<Layer>;
  /** userId: who asked, recorded on the drop job of an upload layer. */
  remove(id: string, userId?: string | null): Promise<void>;
  refresh(id: string, userId?: string | null): Promise<Layer>;
  cacheStats(id: string): Promise<LayerCacheStats>;
  /**
   * Starts a purge of all of the layer's cached tiles, in any mode. Returns
   * the job, or the purge already queued that covers it (D-076).
   */
  emptyCache(id: string, userId?: string | null): Promise<JobRow>;
}

/** Makes a URL-safe slug: lower case ASCII letters, digits and dashes. */
export function slugify(text: string, fallback = "layer"): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || fallback;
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

/** The driver's error, through drizzle's wrapper (it keeps it as `cause`). */
export function pgError(e: unknown): DatabaseError | undefined {
  for (let cur: unknown = e; cur; cur = cur instanceof Error ? cur.cause : undefined) {
    if (cur instanceof DatabaseError) return cur;
  }
  return undefined;
}

/** SQLSTATE of the errors karta.register_layer raises; DETAIL holds the code. */
const REGISTRY_SQLSTATE = "KA001";
const REGISTRY_STATUS: Record<string, RegistryStatus> = {
  table_not_found: 404,
  geometry_column_required: 400,
  geometry_column_not_found: 400,
  primary_key_mismatch: 400,
  primary_key_required: 400,
  srid_unknown: 422,
  composite_primary_key: 422,
  primary_key_missing: 422,
  already_registered: 409,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLayerRegistry(
  db: Db,
  options: {
    dataSchema: string;
    /** Starts the job that drops an upload layer's table (D-049). */
    jobs: Pick<JobService, "record" | "enqueue">;
  },
): LayerRegistry {
  async function get(id: string): Promise<Layer> {
    const [layer] = UUID.test(id)
      ? await db.select().from(schema.layers).where(eq(schema.layers.id, id))
      : [];
    if (!layer) throw new RegistryError(404, "layer_not_found", `No layer with id ${id}.`);
    return layer;
  }

  /**
   * Records a tile-cache purge of the layer in the caller's transaction,
   * unless a queued one already covers it (a queued `all` covers `stale`).
   * Enqueue a created job after commit (D-061, D-076).
   */
  async function recordPurge(
    tx: DbOrTx,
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
    const job = await options.jobs.record(tx, {
      type: "tile_cache_purge",
      payload: { layer_id: layerId, scope },
      layerId,
      createdBy,
    });
    return { job, created: true };
  }

  return {
    listSources: () => listSourceTables(db, { dataSchema: options.dataSchema }),

    async registerTable(input) {
      const [source] = await listSourceTables(db, {
        dataSchema: options.dataSchema,
        schema: input.schema,
        table: input.table,
      });
      if (!source) {
        throw new RegistryError(
          404,
          "table_not_found",
          `No table ${input.schema}.${input.table} with a geometry column that kartaCMS can read. ` +
            "The database owner grants access (USAGE on the schema, SELECT on the table).",
        );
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
        return await get(id);
      } catch (e) {
        const err = pgError(e);
        if (err?.code === REGISTRY_SQLSTATE && err.detail) {
          throw new RegistryError(REGISTRY_STATUS[err.detail] ?? 400, err.detail, err.message);
        }
        throw e;
      }
    },

    list: () => db.select().from(schema.layers).orderBy(desc(schema.layers.createdAt)),

    get,

    async update(id, changes, userId = null) {
      const current = await get(id);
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
      if (changes.mode === "published") {
        throw new RegistryError(
          400,
          "mode_not_available",
          "Published mode is not available yet; choose live or cached.",
        );
      }
      if (changes.mode === "cached" && current.mode !== "cached" && !isCacheable(current)) {
        throw new RegistryError(
          400,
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
        maxAge ?? current.cacheMaxAgeSeconds ?? (mode === "cached" ? DEFAULT_CACHE_MAX_AGE : null);
      // The zoom range decides which tiles exist: a new revision, so caches miss (D-051).
      // The mode and the maximum age do not change tile contents (D-074).
      const altersTiles = minZoom !== current.minZoom || maxZoom !== current.maxZoom;
      const { layer, purge } = await db.transaction(async (tx) => {
        const [layer] = await tx
          .update(schema.layers)
          .set({
            ...(title !== undefined ? { title } : {}),
            ...(changes.description !== undefined ? { description: changes.description } : {}),
            ...(changes.attribution !== undefined ? { attribution: changes.attribution } : {}),
            ...(changes.licence !== undefined ? { licence: changes.licence } : {}),
            ...(changes.visibility !== undefined ? { visibility: changes.visibility } : {}),
            minZoom,
            maxZoom,
            mode,
            cacheMaxAgeSeconds,
            ...(altersTiles ? { revision: sql`${schema.layers.revision} + 1` } : {}),
          })
          .where(eq(schema.layers.id, id))
          .returning();
        if (!layer) throw new RegistryError(404, "layer_not_found", `No layer with id ${id}.`);
        await notifyCatalog(tx, { entity: "layer", id, action: "update" });
        // Old revisions of a cached layer, and every tile of a layer leaving
        // cached mode, only take space now: purge them (D-076).
        const needsPurge =
          (altersTiles && layer.mode === "cached") ||
          (current.mode === "cached" && layer.mode !== "cached");
        const purge = needsPurge ? await recordPurge(tx, id, "stale", userId) : undefined;
        return { layer, purge };
      });
      // After commit (D-061). A failure is recorded on the job, which can be retried.
      if (purge?.created) await options.jobs.enqueue(purge.job);
      return layer;
    },

    async remove(id, userId = null) {
      const layer = await get(id);
      // Only a table in the data schema is ever dropped; anything else keeps its table.
      const ownsTable =
        layer.sourceType === "upload" &&
        layer.sourceSchema === options.dataSchema &&
        layer.sourceTable !== null;
      if (!ownsTable || layer.sourceTable === null) {
        // Removes kartaCMS's records only; the source table is never touched (rule 1).
        await db.transaction(async (tx) => {
          await tx.delete(schema.layers).where(eq(schema.layers.id, id));
          await notifyCatalog(tx, { entity: "layer", id, action: "delete" });
        });
        return;
      }
      // An upload layer owns its table in the data schema. The row and its styles
      // go now; the worker drops the table (D-049). Recording the job in the same
      // transaction means the table is never orphaned without a job saying so.
      const table = layer.sourceTable;
      const job = await db.transaction(async (tx) => {
        await tx.delete(schema.layers).where(eq(schema.layers.id, id));
        await notifyCatalog(tx, { entity: "layer", id, action: "delete" });
        return options.jobs.record(tx, {
          type: "drop_uploaded_table",
          payload: { table },
          uploadId: layer.uploadId,
          createdBy: userId,
        });
      });
      // After commit (D-061). A failure is recorded on the job, which can be retried.
      await options.jobs.enqueue(job);
    },

    async refresh(id, userId = null) {
      await get(id);
      // The refresh action (D-051): a new revision, so every cache key changes.
      const { layer, purge } = await db.transaction(async (tx) => {
        const [layer] = await tx
          .update(schema.layers)
          .set({ revision: sql`${schema.layers.revision} + 1` })
          .where(eq(schema.layers.id, id))
          .returning();
        if (!layer) throw new RegistryError(404, "layer_not_found", `No layer with id ${id}.`);
        await notifyCatalog(tx, { entity: "layer", id, action: "update" });
        // The tiles of the old revision are never served again (D-076).
        const purge =
          layer.mode === "cached" ? await recordPurge(tx, id, "stale", userId) : undefined;
        return { layer, purge };
      });
      if (purge?.created) await options.jobs.enqueue(purge.job);
      return layer;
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
          coalesce(sum(octet_length(c.tile)), 0)::bigint as bytes,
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

    async emptyCache(id, userId = null) {
      await get(id);
      const { job, created } = await db.transaction((tx) => recordPurge(tx, id, "all", userId));
      return created ? options.jobs.enqueue(job) : job;
    },
  };
}
