/**
 * The style API's service (D-062): a layer's stored styles, and the attribute
 * statistics the visual editor needs. Style writes send the catalog NOTIFY in
 * the same transaction and never bump the layer revision: tiles do not change
 * (D-051).
 */
import { and, asc, eq, isNotNull, ne, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { lockForChange, type Manager } from "../permissions/manage.js";
import type { Layer } from "../registry/layers.js";
import { startingStyleFor } from "../registry/starting-styles.js";
import { RemoteOptions } from "../remote/options.js";
import { glyphsUrl, spriteId, spriteUrl } from "./assets.js";
import { invalidStyleMessage, validateLayerStyle } from "./validate.js";

type StyleRow = typeof schema.styles.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A style as the API returns it. */
export interface StyleJson {
  id: string;
  layerId: string;
  name: string;
  spec: unknown;
  isDefault: boolean;
  /** How many maps chose this style; they fall back to the default if it is deleted. */
  usedBy: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewStyle {
  name: string;
  spec?: unknown;
  /** A style id of the same layer to copy. */
  copyFrom?: string | undefined;
}

export interface StyleChanges {
  name?: string | undefined;
  spec?: unknown;
  /** The style's `updatedAt` as the editor read it: 409 style_changed when it is another now. */
  updatedAt?: string | undefined;
}

export interface AttributeStats {
  attribute: { name: string; type: string };
  count: number;
  nulls: number;
  /** The 50 most common values, most common first. */
  values: { value: unknown; count: number }[];
  /** For numeric types only. Breaks are the edges between classes: classes - 1 numbers. */
  numeric?: {
    min: number;
    max: number;
    breaks: { equalInterval: number[]; quantile: number[] };
  };
}

/**
 * `actor` is who asks: they must manage the layer (D-169), which each change
 * checks in its transaction. Null is the server itself, with every right.
 */
export interface StyleService {
  list(layerId: string): Promise<StyleJson[]>;
  get(layerId: string, styleId: string): Promise<StyleJson>;
  create(layerId: string, input: NewStyle, actor: Manager | null): Promise<StyleJson>;
  update(
    layerId: string,
    styleId: string,
    changes: StyleChanges,
    actor: Manager | null,
  ): Promise<StyleJson>;
  remove(layerId: string, styleId: string, actor: Manager | null): Promise<void>;
  setDefault(layerId: string, styleId: string, actor: Manager | null): Promise<Layer>;
  attributeStats(layerId: string, attribute: string, classes: number): Promise<AttributeStats>;
}

export const MAX_STYLE_NAME = 100;
/** Most common values returned by the stats. */
export const TOP_VALUES = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** SQLSTATE query_canceled: statement_timeout (D-050). */
const QUERY_CANCELED = "57014";

/** Numeric PostgreSQL types, as format_type() writes them. Arrays are not. */
export function isNumericType(pgType: string): boolean {
  const t = pgType.trim().toLowerCase();
  if (t.endsWith("]")) return false;
  return /^(smallint|integer|bigint|real|double precision|numeric|decimal)\b/.test(t);
}

/** Edges between `classes` equal-width classes from min to max. */
export function equalIntervalBreaks(min: number, max: number, classes: number): number[] {
  const width = (max - min) / classes;
  return Array.from({ length: classes - 1 }, (_, i) => min + width * (i + 1));
}

function styleToJson(row: StyleRow, defaultStyleId: string | null, usedBy: number): StyleJson {
  return {
    id: row.id,
    layerId: row.layerId,
    name: row.name,
    spec: row.spec,
    isDefault: row.id === defaultStyleId,
    usedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_STYLE_NAME) {
    throw new ApiError(400, "invalid_body", `A style name has 1 to ${MAX_STYLE_NAME} characters.`);
  }
  return trimmed;
}

export function createStyleService(db: Db, options: { pubBaseUrl: string }): StyleService {
  const pubBaseUrl = options.pubBaseUrl.replace(/\/+$/, "");

  const layerNotFound = (id: string) =>
    new ApiError(404, "layer_not_found", `No layer with id ${id}.`);
  /** 404 for a style in the path; 422 for one the body names (D-111). */
  const styleNotFound = (id: string, status: 404 | 422 = 404) =>
    new ApiError(status, "style_not_found", `No style with id ${id} on this layer.`);

  async function getLayer(id: string): Promise<Layer> {
    if (!UUID.test(id)) throw layerNotFound(id);
    const [layer] = await db.select().from(schema.layers).where(eq(schema.layers.id, id));
    if (!layer) throw layerNotFound(id);
    return layer;
  }

  /** The layer for a change by `actor`: locked, so name checks and the default pointer never race. */
  const lockLayer = async (tx: Tx, id: string, actor: Manager | null): Promise<Layer> =>
    (await lockForChange(tx, actor, id)).layer;

  async function getStyle(
    tx: Db | Tx,
    layerId: string,
    styleId: string,
    missing: 404 | 422 = 404,
  ): Promise<StyleRow> {
    if (!UUID.test(styleId)) throw styleNotFound(styleId, missing);
    const [row] = await tx
      .select()
      .from(schema.styles)
      .where(and(eq(schema.styles.id, styleId), eq(schema.styles.layerId, layerId)));
    if (!row) throw styleNotFound(styleId, missing);
    return row;
  }

  /** Maps that chose each of a layer's styles, by style id. */
  async function usage(
    tx: Db | Tx,
    layerId: string,
    styleId?: string,
  ): Promise<Map<string, number>> {
    const rows = await tx
      .select({ styleId: schema.mapLayers.styleId, n: sql<number>`count(*)::int` })
      .from(schema.mapLayers)
      .where(
        and(
          eq(schema.mapLayers.layerId, layerId),
          styleId ? eq(schema.mapLayers.styleId, styleId) : isNotNull(schema.mapLayers.styleId),
        ),
      )
      .groupBy(schema.mapLayers.styleId);
    return new Map(rows.flatMap((r) => (r.styleId ? [[r.styleId, r.n] as const] : [])));
  }

  async function ensureNameFree(tx: Tx, layerId: string, name: string, except?: string) {
    const [taken] = await tx
      .select({ id: schema.styles.id })
      .from(schema.styles)
      .where(
        and(
          eq(schema.styles.layerId, layerId),
          sql`lower(${schema.styles.name}) = lower(${name})`,
          except ? ne(schema.styles.id, except) : undefined,
        ),
      )
      .limit(1);
    if (taken) {
      throw new ApiError(
        409,
        "style_name_taken",
        `This layer already has a style named "${name}".`,
      );
    }
  }

  /** A vector remote layer's source layers (D-091); undefined for other layers. */
  async function sourceLayersOf(tx: Db | Tx, layer: Layer): Promise<string[] | undefined> {
    if (layer.sourceType !== "remote" || layer.kind !== "vector") return undefined;
    const [row] = await tx
      .select({ options: schema.remoteSources.options })
      .from(schema.remoteSources)
      .where(eq(schema.remoteSources.layerId, layer.id));
    const options = RemoteOptions.safeParse(row?.options ?? {});
    return options.success ? (options.data.sourceLayers ?? []) : [];
  }

  /** An uploaded raster's current build: how its tiles hold pixels (D-103). */
  async function rasterBuildOf(
    tx: Db | Tx,
    layer: Layer,
  ): Promise<
    { tileEncoding: "image" | "dem" | null; encoding: { offset: number } | null } | undefined
  > {
    if (layer.kind !== "raster" || layer.sourceType === "remote" || !layer.currentBuildId) {
      return undefined;
    }
    const [build] = await tx
      .select({ tileEncoding: schema.builds.tileEncoding, encoding: schema.builds.encoding })
      .from(schema.builds)
      .where(eq(schema.builds.id, layer.currentBuildId));
    return build;
  }

  /** Validates a spec against the style the layer would be assembled into. */
  async function checkSpec(layer: Layer, spec: unknown): Promise<unknown> {
    const sets = await db
      .select({ slug: schema.spriteSets.slug, revision: schema.spriteSets.revision })
      .from(schema.spriteSets)
      .where(isNotNull(schema.spriteSets.storagePrefix))
      .orderBy(asc(schema.spriteSets.slug));
    const result = validateLayerStyle(spec, {
      slug: layer.slug,
      kind: layer.kind,
      tileEncoding: (await rasterBuildOf(db, layer))?.tileEncoding,
      sourceLayers: await sourceLayersOf(db, layer),
      sprites: sets.map((s) => ({ id: spriteId(s.slug), url: spriteUrl(pubBaseUrl, s) })),
      glyphs: glyphsUrl(pubBaseUrl),
    });
    if (!result.ok) throw new ApiError(422, "invalid_style", invalidStyleMessage(result.problems));
    return spec;
  }

  return {
    async list(layerId) {
      const layer = await getLayer(layerId);
      const rows = await db
        .select()
        .from(schema.styles)
        .where(eq(schema.styles.layerId, layerId))
        .orderBy(asc(schema.styles.name), asc(schema.styles.id));
      const used = await usage(db, layerId);
      const styles = rows.map((r) => styleToJson(r, layer.defaultStyleId, used.get(r.id) ?? 0));
      return [...styles.filter((s) => s.isDefault), ...styles.filter((s) => !s.isDefault)];
    },

    async get(layerId, styleId) {
      const layer = await getLayer(layerId);
      const used = await usage(db, layerId, styleId);
      return styleToJson(
        await getStyle(db, layerId, styleId),
        layer.defaultStyleId,
        used.get(styleId) ?? 0,
      );
    },

    async create(layerId, input, actor) {
      const name = cleanName(input.name);
      if (input.spec !== undefined && input.copyFrom !== undefined) {
        throw new ApiError(400, "invalid_body", "Give spec or copyFrom, not both.");
      }
      const layer = await getLayer(layerId);
      const spec = input.spec !== undefined ? await checkSpec(layer, input.spec) : undefined;
      return transact(db, async (tx) => {
        const locked = await lockLayer(tx, layerId, actor);
        await ensureNameFree(tx, layerId, name);
        const source =
          spec ??
          (input.copyFrom !== undefined
            ? (await getStyle(tx, layerId, input.copyFrom, 422)).spec
            : startingStyleFor({
                kind: locked.kind,
                geometryType: locked.geometryType,
                build: await rasterBuildOf(tx, locked),
                raster: locked.raster,
                remote:
                  locked.sourceType === "remote"
                    ? { options: { sourceLayers: await sourceLayersOf(tx, locked) } }
                    : undefined,
              }));
        const [row] = await tx
          .insert(schema.styles)
          .values({ layerId, name, spec: source })
          .returning();
        if (!row) throw new Error("Inserting the style returned no row.");
        await notifyCatalog(tx, { entity: "style", id: row.id, action: "insert" });
        return styleToJson(row, locked.defaultStyleId, 0);
      });
    },

    async update(layerId, styleId, changes, actor) {
      const name = changes.name !== undefined ? cleanName(changes.name) : undefined;
      const layer = await getLayer(layerId);
      const spec = changes.spec !== undefined ? await checkSpec(layer, changes.spec) : undefined;
      return transact(db, async (tx) => {
        const locked = await lockLayer(tx, layerId, actor);
        const stored = await getStyle(tx, layerId, styleId);
        // A rename of a field (D-178) holds the layer's lock too, so what it wrote is seen here.
        if (
          changes.updatedAt !== undefined &&
          new Date(changes.updatedAt).getTime() !== stored.updatedAt.getTime()
        ) {
          throw new ApiError(409, "style_changed", "This style was changed since you opened it.");
        }
        if (name !== undefined) await ensureNameFree(tx, layerId, name, styleId);
        const [row] = await tx
          .update(schema.styles)
          .set({
            ...(name !== undefined ? { name } : {}),
            ...(spec !== undefined ? { spec } : {}),
            updatedAt: new Date(),
          })
          .where(and(eq(schema.styles.id, styleId), eq(schema.styles.layerId, layerId)))
          .returning();
        if (!row) throw styleNotFound(styleId);
        await notifyCatalog(tx, { entity: "style", id: row.id, action: "update" });
        const used = await usage(tx, layerId, styleId);
        return styleToJson(row, locked.defaultStyleId, used.get(styleId) ?? 0);
      });
    },

    async remove(layerId, styleId, actor) {
      await transact(db, async (tx) => {
        const layer = await lockLayer(tx, layerId, actor);
        await getStyle(tx, layerId, styleId);
        if (layer.defaultStyleId === styleId) {
          throw new ApiError(
            409,
            "style_is_default",
            "The default style cannot be deleted. Make another style the default first.",
          );
        }
        await tx.delete(schema.styles).where(eq(schema.styles.id, styleId));
        await notifyCatalog(tx, { entity: "style", id: styleId, action: "delete" });
      });
    },

    async setDefault(layerId, styleId, actor) {
      return transact(db, async (tx) => {
        await lockLayer(tx, layerId, actor);
        await getStyle(tx, layerId, styleId);
        const [layer] = await tx
          .update(schema.layers)
          .set({ defaultStyleId: styleId })
          .where(eq(schema.layers.id, layerId))
          .returning();
        if (!layer) throw layerNotFound(layerId);
        await notifyCatalog(tx, { entity: "style", id: styleId, action: "update" });
        return layer;
      });
    },

    async attributeStats(layerId, attributeName, classes) {
      const layer = await getLayer(layerId);
      const attribute = layer.attributes.find((a) => a.name === attributeName);
      if (!attribute || !layer.sourceSchema || !layer.sourceTable) {
        throw new ApiError(
          404,
          "attribute_not_found",
          `The layer has no attribute named "${attributeName}".`,
        );
      }
      // Names from introspection, always quoted as identifiers (rule 14).
      const table = sql`${sql.identifier(layer.sourceSchema)}.${sql.identifier(layer.sourceTable)}`;
      const col = sql.identifier(attribute.name);
      try {
        const totals = await db.execute<{ count: string; nulls: string }>(sql`
          select count(*) as count, count(*) filter (where ${col} is null) as nulls
          from ${table}
        `);
        const top = await db.execute<{ value: unknown; count: string }>(sql`
          select to_jsonb(v) as value, count(*) as count
          from (select ${col} as v from ${table} where ${col} is not null) s
          group by 1
          order by 2 desc, 1
          limit ${TOP_VALUES}
        `);
        const stats: AttributeStats = {
          attribute: { name: attribute.name, type: attribute.type },
          count: Number(totals.rows[0]?.count ?? 0),
          nulls: Number(totals.rows[0]?.nulls ?? 0),
          values: top.rows.map((r) => ({ value: r.value, count: Number(r.count) })),
        };
        if (isNumericType(attribute.type)) {
          const fractions = Array.from({ length: classes - 1 }, (_, i) => (i + 1) / classes);
          const fractionsSql = sql.raw(`array[${fractions.join(",")}]::float8[]`);
          const numeric = await db.execute<{
            min: number | null;
            max: number | null;
            quantile: number[] | null;
          }>(sql`
            select min(v) as min, max(v) as max,
              percentile_disc(${fractionsSql}) within group (order by v) as quantile
            from (select ${col}::float8 as v from ${table} where ${col} is not null) s
            where v not in ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)
          `);
          const n = numeric.rows[0];
          if (n && n.min !== null && n.max !== null) {
            const min = Number(n.min);
            const max = Number(n.max);
            stats.numeric = {
              min,
              max,
              breaks: {
                equalInterval: equalIntervalBreaks(min, max, classes),
                quantile: (n.quantile ?? []).map(Number),
              },
            };
          }
        }
        return stats;
      } catch (e) {
        const err = pgError(e);
        if (err?.code === QUERY_CANCELED) {
          throw new ApiError(
            503,
            "stats_timed_out",
            "Computing the statistics took too long (statement_timeout). Try again later.",
          );
        }
        if (err?.code === "42P01" || err?.code === "42703") {
          throw new ApiError(
            404,
            "attribute_not_found",
            `The source table or the column "${attributeName}" no longer exists.`,
          );
        }
        throw e;
      }
    },
  };
}
