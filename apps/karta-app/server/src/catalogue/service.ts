/**
 * The public catalogue (D-122): public maps and public layers, searched and
 * listed for `/explore`, with one SQL statement per question. Not the tile
 * path (rule 2 does not apply), and only Karta's own tables are read.
 *
 * A public layer is listed only when the tile path serves it: a vector layer,
 * a remote layer, or an uploaded raster whose current build has its display
 * tiles (as `loadCatalog` decides). A layer is listed whether or not a map
 * uses it.
 *
 * Both only when an admin lists them (`listed`, D-208): what a publisher makes
 * public opens by its link alone, unless the setting `listAll` lists it too.
 */
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { type DescribedAttribute, describedAttributes } from "../registry/fields.js";
import { CATALOGUE_KEY, type FeaturedRef } from "./settings.js";

export type CatalogueItemType = "map" | "layer";
export type CatalogueSort = "updated" | "title";

export interface CatalogueQuery {
  q?: string | undefined;
  type?: CatalogueItemType | undefined;
  keyword?: string | undefined;
  sort?: CatalogueSort | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export const DEFAULT_CATALOGUE_LIMIT = 24;
export const MAX_CATALOGUE_LIMIT = 48;
/** The most keywords the answer offers as filters. */
export const TOP_KEYWORDS = 30;

export interface CatalogueLayerInfo {
  kind: "vector" | "raster";
  geometryType: string | null;
  sourceType: "postgis_table" | "upload" | "remote";
}

export interface CatalogueItem {
  /** For the settings only; the public answers leave it out. */
  id: string;
  type: CatalogueItemType;
  slug: string;
  title: string;
  description: string | null;
  keywords: string[];
  updatedAt: string;
  thumbnailUrl: string | null;
  url: string;
  layer?: CatalogueLayerInfo;
}

export interface CatalogueResult {
  total: number;
  items: CatalogueItem[];
  keywords: { keyword: string; count: number }[];
  /** Every listed map and layer, before any filter: for the page's heading. */
  counts: { maps: number; layers: number };
}

/** What `/explore/layers/:slug` and its API need of one public layer. */
export interface CatalogueLayerRow {
  slug: string;
  title: string;
  description: string | null;
  keywords: string[];
  contact: string | null;
  attribution: string | null;
  licence: string | null;
  kind: "vector" | "raster";
  geometryType: string | null;
  sourceType: "postgis_table" | "upload" | "remote";
  extent: [number, number, number, number] | null;
  minZoom: number;
  maxZoom: number;
  updatedAt: string;
  thumbnailId: string | null;
  /** In display order, with the labels and descriptions of the field settings (D-158). */
  attributes: DescribedAttribute[];
  /** The layer has a source table OGC API Features can read (as `isFeatureCollection`). */
  hasFeatures: boolean;
  /** An uploaded raster's tiles: imagery, or values encoded as raster-dem (D-103). */
  tileEncoding: "image" | "dem" | null;
  /** Listed maps that use it, by title. */
  maps: { slug: string; title: string }[];
}

/** A public item's title, description and thumbnail, for a page's head tags (D-124). */
export interface CataloguePage {
  title: string;
  description: string | null;
  thumbnailId: string | null;
}

export interface MapPage extends CataloguePage {
  listed: boolean;
  /** The colour behind the map (D-230), for the moment before it is there. */
  background: string | null;
}

export interface SitemapEntry {
  type: CatalogueItemType;
  slug: string;
  updatedAt: string;
}

export interface CatalogueService {
  search(query: CatalogueQuery): Promise<CatalogueResult>;
  /** Those of the given maps and layers that are listed, in the given order (D-200). */
  featured(refs: readonly FeaturedRef[]): Promise<CatalogueItem[]>;
  /** A public layer the catalogue lists, or undefined for a private or unknown one. */
  layer(slug: string): Promise<CatalogueLayerRow | undefined>;
  /** A public map's head-tag fields, whatever the catalogue setting. */
  mapPage(slug: string): Promise<MapPage | undefined>;
  /** A listed layer's head-tag fields. */
  layerPage(slug: string): Promise<CataloguePage | undefined>;
  /**
   * The content type of a thumbnail a public map or layer points at, or
   * undefined: a thumbnail of a private item is never served (D-123).
   */
  thumbnailType(id: string): Promise<string | undefined>;
  /** Every listed map and layer, for the sitemap. */
  sitemap(): Promise<SitemapEntry[]>;
  /** How many maps and layers the catalogue lists when it is on. */
  publicCounts(): Promise<{ maps: number; layers: number }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The sitemap protocol's limit of URLs per file. */
const MAX_SITEMAP_ENTRIES = 50_000;

export const thumbnailUrl = (id: string | null): string | null =>
  id ? `/pub/thumbnails/${id}` : null;

/** The viewer page of an item, relative to the app's URL. */
export const itemUrl = (type: CatalogueItemType, slug: string): string =>
  type === "map" ? `/m/${encodeURIComponent(slug)}` : `/explore/layers/${encodeURIComponent(slug)}`;

/** `%`, `_` and `\` match themselves in ILIKE. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** The setting that lists everything public (D-208), asked once per statement. */
const LISTS_ALL = sql`exists (select 1 from ${schema.instanceSettings} s
  where s.key = ${CATALOGUE_KEY} and s.value -> 'listAll' = 'true'::jsonb)`;

/** A public layer that the tile path serves; `l` is the layer, `b` its current build. */
const LISTED_LAYER = sql`l.visibility = 'public' and (l.listed or ${LISTS_ALL}) and (
  l.kind = 'vector' or l.source_type = 'remote'
  or (b.format = 'cog' and b.tiles_key is not null)
)`;

/** A public map that an admin lists; `m` is the map. */
const LISTED_MAP = sql`m.visibility = 'public' and (m.listed or ${LISTS_ALL})`;

/** Every public map and layer that the catalogue lists. */
const listedItems = () => sql`
  select 'map'::text as type, m.id, m.slug, m.title, m.description, m.keywords,
         m.updated_at, ${MAP_THUMBNAIL} as thumbnail_id,
         null::text as kind, null::text as geometry_type, null::text as source_type
  from ${schema.maps} m
  where ${LISTED_MAP}
  union all
  select 'layer'::text, l.id, l.slug, l.title, l.description, l.keywords,
         l.updated_at, l.thumbnail_id,
         l.kind::text, l.geometry_type, l.source_type::text
  from ${schema.layers} l
  left join ${schema.builds} b on b.id = l.current_build_id
  where ${LISTED_LAYER}`;

/**
 * A public map's thumbnail, unless the map holds a layer that is neither public
 * nor opened by it (D-170): the picture may show it. `m` is the map.
 */
const MAP_THUMBNAIL = sql`case when not exists (
  select 1 from ${schema.mapLayers} tml join ${schema.layers} tl on tl.id = tml.layer_id
  where tml.map_id = m.id and tl.visibility <> 'public' and tl.id <> all(m.opened_layer_ids)
) then m.thumbnail_id end`;

const ORDER: Record<CatalogueSort, SQL> = {
  updated: sql.raw("updated_at desc, type, slug"),
  title: sql.raw("lower(title), title, type, slug"),
};

/** A timestamp from JSON or the driver, as the API writes it. */
const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

function extentOf(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [w, s, e, n] = value.map(Number);
  if ([w, s, e, n].some((v) => v === undefined || !Number.isFinite(v))) return null;
  return [w as number, s as number, e as number, n as number];
}

function itemOf(r: Record<string, unknown>): CatalogueItem {
  const itemType = r.type as CatalogueItemType;
  const slug = String(r.slug);
  return {
    id: String(r.id),
    type: itemType,
    slug,
    title: String(r.title),
    description: (r.description as string | null) ?? null,
    keywords: asStrings(r.keywords),
    updatedAt: iso(r.updated_at),
    thumbnailUrl: thumbnailUrl((r.thumbnail_id as string | null) ?? null),
    url: itemUrl(itemType, slug),
    ...(itemType === "layer"
      ? {
          layer: {
            kind: r.kind as CatalogueLayerInfo["kind"],
            geometryType: (r.geometry_type as string | null) ?? null,
            sourceType: r.source_type as CatalogueLayerInfo["sourceType"],
          },
        }
      : {}),
  };
}

export function createCatalogueService(db: Db): CatalogueService {
  return {
    async search(query) {
      const q = query.q?.trim() || null;
      const pattern = q ? `%${escapeLike(q)}%` : null;
      const keyword = query.keyword?.trim() || null;
      const type = query.type ?? null;
      const limit = query.limit ?? DEFAULT_CATALOGUE_LIMIT;
      const offset = query.offset ?? 0;
      const order = ORDER[query.sort ?? "updated"];
      const result = await db.execute<{
        total: number;
        items: Record<string, unknown>[];
        keywords: { keyword: string; count: number }[];
        counts: { maps: number; layers: number };
      }>(sql`
        with items as (
          ${listedItems()}
        ),
        matched as (
          select * from items i
          where (${type}::text is null or i.type = ${type}::text)
            and (${pattern}::text is null
              or i.title ilike ${pattern}::text
              or i.description ilike ${pattern}::text
              or exists (select 1 from unnest(i.keywords) k where k ilike ${pattern}::text))
            and (${keyword}::text is null
              or exists (select 1 from unnest(i.keywords) k where lower(k) = lower(${keyword}::text)))
        ),
        page as (
          select *, row_number() over (order by ${order}) as ord
          from matched
          order by ${order}
          limit ${limit} offset ${offset}
        )
        select
          (select count(*)::int from matched) as total,
          (select json_build_object(
             'maps', count(*) filter (where type = 'map'),
             'layers', count(*) filter (where type = 'layer'))
           from items) as counts,
          coalesce((select json_agg(p order by p.ord) from page p), '[]'::json) as items,
          coalesce((
            select json_agg(t order by t.count desc, lower(t.keyword))
            from (
              -- The most common spelling; ties bytewise, so the database's
              -- collation never decides.
              select mode() within group (order by kw collate "C") as keyword, count(*)::int as count
              from items, unnest(items.keywords) kw
              group by lower(kw)
              order by count(*) desc, lower(kw)
              limit ${TOP_KEYWORDS}
            ) t
          ), '[]'::json) as keywords
      `);
      const row = result.rows[0];
      const items = (row?.items ?? []).map(itemOf);
      return {
        total: row?.total ?? 0,
        items,
        keywords: row?.keywords ?? [],
        counts: row?.counts ?? { maps: 0, layers: 0 },
      };
    },

    async featured(refs) {
      if (refs.length === 0) return [];
      const wanted = sql.join(
        refs.map(({ type, id }, at) => sql`(${type}::text, ${id}::uuid, ${at}::int)`),
        sql`, `,
      );
      const result = await db.execute<Record<string, unknown>>(sql`
        select i.* from (${listedItems()}) i
        join (values ${wanted}) w (type, id, at) on w.type = i.type and w.id = i.id
        order by w.at
      `);
      return result.rows.map(itemOf);
    },

    async layer(slug) {
      const result = await db.execute<Record<string, unknown>>(sql`
        select l.slug, l.title, l.description, l.keywords, l.contact, l.attribution, l.licence,
               l.kind::text as kind, l.geometry_type, l.source_type::text as source_type,
               l.extent, l.min_zoom, l.max_zoom, l.updated_at, l.thumbnail_id, l.attributes, l.fields,
               (l.source_type <> 'remote' and l.kind = 'vector'
                 and l.source_schema is not null and l.source_table is not null
                 and l.geometry_column is not null and l.srid is not null) as has_features,
               b.tile_encoding::text as tile_encoding,
               coalesce((
                 select json_agg(json_build_object('slug', m.slug, 'title', m.title)
                                 order by lower(m.title), m.slug)
                 from ${schema.mapLayers} ml
                 join ${schema.maps} m on m.id = ml.map_id
                 where ml.layer_id = l.id and ${LISTED_MAP}
               ), '[]'::json) as maps
        from ${schema.layers} l
        left join ${schema.builds} b on b.id = l.current_build_id
        where l.slug = ${slug} and ${LISTED_LAYER}
      `);
      const r = result.rows[0];
      if (!r) return undefined;
      const kind = r.kind as CatalogueLayerRow["kind"];
      const attributes = Array.isArray(r.attributes)
        ? (r.attributes as { name: unknown; type: unknown }[]).map((a) => ({
            name: String(a.name),
            type: String(a.type),
          }))
        : [];
      return {
        slug: String(r.slug),
        title: String(r.title),
        description: (r.description as string | null) ?? null,
        keywords: asStrings(r.keywords),
        contact: (r.contact as string | null) ?? null,
        attribution: (r.attribution as string | null) ?? null,
        licence: (r.licence as string | null) ?? null,
        kind,
        geometryType: (r.geometry_type as string | null) ?? null,
        sourceType: r.source_type as CatalogueLayerRow["sourceType"],
        extent: extentOf(r.extent),
        minZoom: Number(r.min_zoom),
        maxZoom: Number(r.max_zoom),
        updatedAt: iso(r.updated_at),
        thumbnailId: (r.thumbnail_id as string | null) ?? null,
        attributes:
          kind === "vector"
            ? describedAttributes(attributes, (r.fields as schema.LayerField[]) ?? [])
            : [],
        hasFeatures: r.has_features === true,
        tileEncoding:
          kind === "raster" && r.source_type === "upload"
            ? r.tile_encoding === "dem"
              ? "dem"
              : "image"
            : null,
        maps: (r.maps as { slug: string; title: string }[]) ?? [],
      };
    },

    async mapPage(slug) {
      const result = await db.execute<MapPage & Record<string, unknown>>(sql`
        select m.title, m.description, (m.listed or ${LISTS_ALL}) as listed, ${MAP_THUMBNAIL} as "thumbnailId",
          m.design #>> '{scene,background}' as background
        from ${schema.maps} m
        where m.slug = ${slug} and m.visibility = 'public'
      `);
      return result.rows[0];
    },

    async layerPage(slug) {
      const result = await db.execute<CataloguePage & Record<string, unknown>>(sql`
        select l.title, l.description, l.thumbnail_id as "thumbnailId"
        from ${schema.layers} l
        left join ${schema.builds} b on b.id = l.current_build_id
        where l.slug = ${slug} and ${LISTED_LAYER}
      `);
      return result.rows[0];
    },

    async thumbnailType(id) {
      if (!UUID.test(id)) return undefined;
      const result = await db.execute<{ type: string | null }>(sql`
        select l.thumbnail_type as type from ${schema.layers} l
        where l.thumbnail_id = ${id}::uuid and l.visibility = 'public'
        union all
        select m.thumbnail_type from ${schema.maps} m
        where m.thumbnail_id = ${id}::uuid and m.visibility = 'public'
          and ${MAP_THUMBNAIL} is not null
        limit 1
      `);
      return result.rows[0]?.type ?? undefined;
    },

    async sitemap() {
      const result = await db.execute<{
        type: CatalogueItemType;
        slug: string;
        updated_at: unknown;
      }>(
        sql`
          select 'map'::text as type, m.slug, m.updated_at
          from ${schema.maps} m where ${LISTED_MAP}
          union all
          select 'layer'::text, l.slug, l.updated_at
          from ${schema.layers} l
          left join ${schema.builds} b on b.id = l.current_build_id
          where ${LISTED_LAYER}
          order by type, slug
          limit ${MAX_SITEMAP_ENTRIES - 1}
        `,
      );
      return result.rows.map((r) => ({ type: r.type, slug: r.slug, updatedAt: iso(r.updated_at) }));
    },

    async publicCounts() {
      const result = await db.execute<{ maps: number; layers: number }>(sql`
        select
          (select count(*)::int from ${schema.maps} m where ${LISTED_MAP}) as maps,
          (select count(*)::int from ${schema.layers} l
             left join ${schema.builds} b on b.id = l.current_build_id
             where ${LISTED_LAYER}) as layers
      `);
      return result.rows[0] ?? { maps: 0, layers: 0 };
    },
  };
}
