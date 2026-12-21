import { desc, eq, sql } from "drizzle-orm";
import { DatabaseError } from "pg";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { JobService } from "../jobs/service.js";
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
}

/** Highest zoom kartaCMS serves; matches the WebMercatorQuad matrices it declares. */
export const MAX_ZOOM = 24;

export interface LayerRegistry {
  listSources(): Promise<SourceTable[]>;
  listBasemaps(): Promise<(typeof schema.basemaps.$inferSelect)[]>;
  registerTable(input: RegisterTableInput): Promise<Layer>;
  list(): Promise<Layer[]>;
  get(id: string): Promise<Layer>;
  update(id: string, changes: LayerUpdate): Promise<Layer>;
  /** userId: who asked, recorded on the drop job of an upload layer. */
  remove(id: string, userId?: string | null): Promise<void>;
  refresh(id: string): Promise<Layer>;
}

/** Makes a URL-safe slug: lower case ASCII letters, digits and dashes. */
export function slugify(text: string): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "layer";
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

  return {
    listSources: () => listSourceTables(db, { dataSchema: options.dataSchema }),

    listBasemaps: () =>
      db
        .select()
        .from(schema.basemaps)
        .orderBy(desc(schema.basemaps.isDefault), schema.basemaps.name),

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

    async update(id, changes) {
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
      // The zoom range decides which tiles exist: a new revision, so caches miss (D-051).
      const altersTiles = minZoom !== current.minZoom || maxZoom !== current.maxZoom;
      return db.transaction(async (tx) => {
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
            ...(altersTiles ? { revision: sql`${schema.layers.revision} + 1` } : {}),
          })
          .where(eq(schema.layers.id, id))
          .returning();
        if (!layer) throw new RegistryError(404, "layer_not_found", `No layer with id ${id}.`);
        await notifyCatalog(tx, { entity: "layer", id, action: "update" });
        return layer;
      });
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

    async refresh(id) {
      await get(id);
      // The refresh action (D-051): a new revision, so every cache key changes.
      return db.transaction(async (tx) => {
        const [layer] = await tx
          .update(schema.layers)
          .set({ revision: sql`${schema.layers.revision} + 1` })
          .where(eq(schema.layers.id, id))
          .returning();
        if (!layer) throw new RegistryError(404, "layer_not_found", `No layer with id ${id}.`);
        await notifyCatalog(tx, { entity: "layer", id, action: "update" });
        return layer;
      });
    },
  };
}
