import { desc, eq, like, or, sql } from "drizzle-orm";
import { DatabaseError } from "pg";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { RegistryError } from "./errors.js";
import { listSourceTables, type SourceTable } from "./introspect.js";
import { startingStyle } from "./starting-styles.js";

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
  remove(id: string): Promise<void>;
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

/** "country_borders" → "Country borders". */
function titleFromTable(table: string): string {
  const words = table.replace(/[_-]+/g, " ").trim();
  return words ? words[0]?.toUpperCase() + words.slice(1) : table;
}

/** The driver's error, through drizzle's wrapper (it keeps it as `cause`). */
function pgError(e: unknown): DatabaseError | undefined {
  for (let cur: unknown = e; cur; cur = cur instanceof Error ? cur.cause : undefined) {
    if (cur instanceof DatabaseError) return cur;
  }
  return undefined;
}
const isUniqueViolation = (e: unknown, constraint: string) =>
  pgError(e)?.code === "23505" && pgError(e)?.constraint === constraint;
const isQueryCanceled = (e: unknown) => pgError(e)?.code === "57014"; // statement_timeout

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLayerRegistry(
  db: Db,
  options: { dataSchema: string; log?: (message: string) => void },
): LayerRegistry {
  const log = options.log ?? (() => {});

  async function get(id: string): Promise<Layer> {
    const [layer] = UUID.test(id)
      ? await db.select().from(schema.layers).where(eq(schema.layers.id, id))
      : [];
    if (!layer) throw new RegistryError(404, "layer_not_found", `No layer with id ${id}.`);
    return layer;
  }

  /**
   * The table's extent in WGS84, from the planner's statistics when they exist,
   * else by scanning the geometry column (bounded by statement_timeout).
   */
  async function extentOf(source: SourceTable, column: string, srid: number) {
    const ident = sql.join(
      [sql.identifier(source.schema), sql.identifier(source.table)],
      sql.raw("."),
    );
    let box: string | null = null;
    if (source.kind !== "view") {
      try {
        const r = await db.execute<{ box: string | null }>(
          sql`select ST_EstimatedExtent(${source.schema}, ${source.table}, ${column})::text as box`,
        );
        box = r.rows[0]?.box ?? null;
      } catch {
        box = null; // No statistics yet, or a relation kind it does not support.
      }
    }
    try {
      // Densify the box before reprojecting it, so curved edges are covered.
      const r = await db.execute<{ w: number; s: number; e: number; n: number }>(sql`
        with b as (
          select ST_SetSRID(coalesce(${box}::box2d, (
            select ST_Extent(${sql.identifier(column)})::box2d from ${ident}
          ))::geometry, ${srid}::int) as g
        ), t as (
          select ST_Transform(ST_Segmentize(g, greatest(ST_XMax(g) - ST_XMin(g), ST_YMax(g) - ST_YMin(g), 1e-9) / 32), 4326) as g
          from b where g is not null
        )
        select greatest(ST_XMin(g), -180) as w, greatest(ST_YMin(g), -90) as s,
               least(ST_XMax(g), 180) as e, least(ST_YMax(g), 90) as n
        from t
      `);
      const row = r.rows[0];
      return row ? [row.w, row.s, row.e, row.n].map(Number) : null;
    } catch (e) {
      if (!isQueryCanceled(e)) throw e;
      log(`Extent of ${source.schema}.${source.table} took too long; left empty.`);
      return null;
    }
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

      const geometry = input.geometryColumn
        ? source.geometryColumns.find((g) => g.name === input.geometryColumn)
        : source.geometryColumns.length === 1
          ? source.geometryColumns[0]
          : undefined;
      if (!geometry) {
        const names = source.geometryColumns.map((g) => g.name).join(", ");
        throw new RegistryError(
          400,
          input.geometryColumn ? "geometry_column_not_found" : "geometry_column_required",
          `Choose the geometry column: ${names}.`,
        );
      }
      if (geometry.srid === 0) {
        throw new RegistryError(
          422,
          "srid_unknown",
          `Column ${geometry.name} has no SRID in its type. kartaCMS never alters your tables: ` +
            "the owner can set one, e.g. ALTER TABLE ... ALTER COLUMN ... TYPE geometry(<type>, <srid>).",
        );
      }

      let primaryKey: string;
      const isTable = source.kind === "table" || source.kind === "partitioned_table";
      if (source.primaryKey.length === 1 && source.primaryKey[0]) {
        primaryKey = source.primaryKey[0];
        if (input.primaryKey && input.primaryKey !== primaryKey) {
          throw new RegistryError(400, "primary_key_mismatch", `The primary key is ${primaryKey}.`);
        }
      } else if (source.primaryKey.length > 1) {
        throw new RegistryError(
          422,
          "composite_primary_key",
          `The primary key of ${source.schema}.${source.table} has several columns; kartaCMS needs one.`,
        );
      } else if (isTable) {
        throw new RegistryError(
          422,
          "primary_key_missing",
          `${source.schema}.${source.table} has no primary key. kartaCMS never alters your tables: ` +
            "ask the owner to add one.",
        );
      } else {
        // Views and the like have no primary key: the admin names a unique column.
        if (!input.primaryKey || !source.attributes.some((a) => a.name === input.primaryKey)) {
          throw new RegistryError(
            400,
            "primary_key_required",
            `${source.schema}.${source.table} is a ${source.kind.replace("_", " ")}: ` +
              "name a column with unique values as primaryKey.",
          );
        }
        primaryKey = input.primaryKey;
      }

      const extent = await extentOf(source, geometry.name, geometry.srid);
      const title = input.title?.trim() || titleFromTable(source.table);
      const style = startingStyle(geometry.type);

      for (let attempt = 0; ; attempt++) {
        const base = slugify(input.title?.trim() || source.table);
        const taken = await db
          .select({ slug: schema.layers.slug })
          .from(schema.layers)
          .where(or(eq(schema.layers.slug, base), like(schema.layers.slug, `${base}-%`)));
        const slug = nextFreeSlug(
          base,
          taken.map((t) => t.slug),
        );
        try {
          // Layer, starting style and the default pointer in one transaction, with the NOTIFY.
          return await db.transaction(async (tx) => {
            const [layer] = await tx
              .insert(schema.layers)
              .values({
                slug,
                kind: "vector",
                sourceType: "postgis_table",
                sourceSchema: source.schema,
                sourceTable: source.table,
                geometryColumn: geometry.name,
                geometryType: geometry.type,
                srid: geometry.srid,
                primaryKey,
                attributes: source.attributes.filter((a) => a.name !== geometry.name),
                title,
                extent,
              })
              .returning();
            if (!layer) throw new Error("Inserting the layer returned no row.");
            const [defaultStyle] = await tx
              .insert(schema.styles)
              .values({ layerId: layer.id, name: "Default", spec: style })
              .returning({ id: schema.styles.id });
            if (!defaultStyle) throw new Error("Inserting the style returned no row.");
            const [updated] = await tx
              .update(schema.layers)
              .set({ defaultStyleId: defaultStyle.id })
              .where(eq(schema.layers.id, layer.id))
              .returning();
            await notifyCatalog(tx, { entity: "layer", id: layer.id, action: "insert" });
            return updated ?? layer;
          });
        } catch (e) {
          if (isUniqueViolation(e, "layers_source_table_key")) {
            throw new RegistryError(
              409,
              "already_registered",
              `${source.schema}.${source.table} is already registered as a layer.`,
            );
          }
          // Someone took the slug between our check and the insert: try the next one.
          if (isUniqueViolation(e, "layers_slug_key") && attempt < 3) continue;
          throw e;
        }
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

    async remove(id) {
      const layer = await get(id);
      if (layer.sourceType === "upload") {
        // Its table is dropped by a worker task (D-049), which arrives with uploads.
        throw new RegistryError(409, "not_supported_yet", "Upload layers cannot be deleted yet.");
      }
      // Removes kartaCMS's records only; the source table is never touched (rule 1).
      await db.transaction(async (tx) => {
        await tx.delete(schema.layers).where(eq(schema.layers.id, id));
        await notifyCatalog(tx, { entity: "layer", id, action: "delete" });
      });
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
