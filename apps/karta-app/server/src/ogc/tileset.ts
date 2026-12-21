/**
 * JSON documents that describe one layer on /ogc: the collection (OGC API
 * Common Part 2), its tileset list and tileset metadata (OGC API Tiles Part 1
 * with the TMS 2.0 JSON encoding), and TileJSON 3.0.0 beside them.
 */

import type { CachedLayer } from "../catalog/cache.js";
import { featureIdColumn } from "../tiles/live.js";
import { demFactors, RASTER_TILE_FORMATS, rasterServe, rasterTileFormat } from "../tiles/raster.js";
import { href, type Link, MEDIA, REL } from "./links.js";
import {
  CRS84,
  EPSG_3857,
  MAX_LATITUDE,
  MAX_TILE_MATRIX,
  tileMatrixSetLimits,
  validExtent,
  WEB_MERCATOR_QUAD_ID,
  WEB_MERCATOR_QUAD_URI,
} from "./tms.js";

/** What a feature property looks like in a tile, from the PostgreSQL type. */
export type PropertyKind = "integer" | "number" | "boolean" | "string";

/**
 * The property's type in a tile. `ST_AsMVT` writes smallint, integer and bigint
 * as integers, real and double precision as floats, boolean as booleans, and
 * every other type through its text output (numeric included); see
 * src/tiles/live.ts. Arrays come out as text.
 */
export function propertyKind(pgType: string): PropertyKind {
  const t = pgType.trim().toLowerCase();
  if (t.endsWith("]")) return "string";
  const base = t.replace(/\(.*\)/, "").trim();
  if (base === "smallint" || base === "integer" || base === "bigint") return "integer";
  if (base === "real" || base === "double precision") return "number";
  if (base === "boolean") return "boolean";
  return "string";
}

/** A JSON Schema `format` for text-encoded types where one applies. */
function propertyFormat(pgType: string): string | undefined {
  const base = pgType.trim().toLowerCase();
  if (base === "date") return "date";
  if (base.startsWith("timestamp")) return "date-time";
  if (base === "uuid") return "uuid";
  return undefined;
}

/**
 * OGC geometry dimension: 0 points, 1 curves, 2 surfaces. Undefined for mixed
 * or unknown types (Geometry, GeometryCollection), as TMS 2.0 asks.
 */
export function geometryDimension(geometryType: string | null): 0 | 1 | 2 | undefined {
  if (!geometryType) return undefined;
  const base = geometryType
    .trim()
    .replace(/(ZM|Z|M)$/i, "")
    .replace(/^Multi/i, "")
    .toLowerCase();
  if (base === "point") return 0;
  if (["linestring", "curve", "compoundcurve", "circularstring"].includes(base)) return 1;
  if (
    ["polygon", "surface", "curvepolygon", "polyhedralsurface", "tin", "triangle"].includes(base)
  ) {
    return 2;
  }
  return undefined;
}

/**
 * The feature properties tiles really carry: an integer primary key becomes
 * the MVT feature id instead of a property (src/tiles/live.ts).
 */
function tileAttributes(layer: CachedLayer) {
  const idColumn = featureIdColumn(layer);
  return layer.attributes.filter((a) => a.name !== idColumn);
}

export function propertiesSchema(layer: CachedLayer): {
  type: "object";
  properties: Record<string, { type: PropertyKind; format?: string }>;
} {
  const properties: Record<string, { type: PropertyKind; format?: string }> = {};
  for (const a of tileAttributes(layer)) {
    const format = propertyFormat(a.type);
    properties[a.name] = { type: propertyKind(a.type), ...(format ? { format } : {}) };
  }
  return { type: "object", properties };
}

/**
 * Zoom range clamped to the tile matrix set: a published layer's comes from
 * its build, so clients overzoom past the build's maximum (D-079).
 */
export function zoomRange(layer: CachedLayer): { min: number; max: number } {
  const source = layer.build ?? layer;
  const min = Math.max(0, Math.min(MAX_TILE_MATRIX, source.minZoom));
  const max = Math.max(min, Math.min(MAX_TILE_MATRIX, source.maxZoom));
  return { min, max };
}

/** The extent tiles cover: a published layer's build bounds, else the layer's extent. */
export function servedExtent(layer: CachedLayer): readonly number[] | null {
  return (layer.build ? validExtent(layer.build.bounds) : undefined) ?? layer.extent;
}

const WORLD: [number, number, number, number] = [-180, -MAX_LATITUDE, 180, MAX_LATITUDE];

/**
 * The layer as its metadata is shown to a caller (D-113). Under a row rule
 * (`rowFilter` not null) the extent, computed over every row, is hidden: no
 * `extent` in collection documents, the whole world as tileset bounds and in
 * style sources. Only for documents: tiles and features use the layer itself.
 */
export function metadataView(layer: CachedLayer, rowFilter: unknown): CachedLayer {
  if (rowFilter === null || rowFilter === undefined) return layer;
  return {
    ...layer,
    extent: null,
    build: layer.build ? { ...layer.build, bounds: null } : undefined,
  };
}

/** The layer's WGS84 bounds, or the whole Web Mercator world. */
function bounds(layer: CachedLayer): [number, number, number, number] {
  return validExtent(servedExtent(layer)) ?? WORLD;
}

function center(layer: CachedLayer): [number, number] {
  const [w, s, e, n] = bounds(layer);
  let lon = (w + e) / 2;
  if (w > e) lon = lon > 0 ? lon - 180 : lon + 180; // Crosses the antimeridian.
  const lat = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, (s + n) / 2));
  return [lon, lat];
}

function optional<K extends string>(key: K, value: string | null): { [P in K]?: string } {
  return (value ? { [key]: value } : {}) as { [P in K]?: string };
}

export function collectionUrl(baseUrl: string, layer: CachedLayer): string {
  return href(baseUrl, "collections", layer.slug);
}

export function tilesetsUrl(baseUrl: string, layer: CachedLayer): string {
  return `${collectionUrl(baseUrl, layer)}/tiles`;
}

export function tilesetUrl(baseUrl: string, layer: CachedLayer): string {
  return `${tilesetsUrl(baseUrl, layer)}/${WEB_MERCATOR_QUAD_ID}`;
}

function tilingSchemeLink(baseUrl: string): Link {
  return {
    href: href(baseUrl, "tileMatrixSets", WEB_MERCATOR_QUAD_ID),
    rel: REL.tilingScheme,
    type: MEDIA.json,
    title: "WebMercatorQuad tiling scheme",
  };
}

/** An imagery raster's map tilesets (D-105). */
export function mapTilesetsUrl(baseUrl: string, layer: CachedLayer): string {
  return `${collectionUrl(baseUrl, layer)}/map/tiles`;
}

export function mapTilesetUrl(baseUrl: string, layer: CachedLayer): string {
  return `${mapTilesetsUrl(baseUrl, layer)}/${WEB_MERCATOR_QUAD_ID}`;
}

/** Whether the layer is an imagery raster: a map collection on /ogc (D-105). */
export function isMapCollection(layer: CachedLayer): boolean {
  return rasterServe(layer) === "imagery";
}

/** One collection (OGC API Common Part 2), as listed in /collections. */
export function collection(baseUrl: string, layer: CachedLayer): Record<string, unknown> {
  const extent = validExtent(layer.extent);
  const map = isMapCollection(layer);
  return {
    id: layer.slug,
    title: layer.title,
    ...optional("description", layer.description),
    ...optional("attribution", layer.attribution),
    ...(extent ? { extent: { spatial: { bbox: [extent], crs: CRS84 } } } : {}),
    dataType: map ? "map" : "vector",
    links: [
      { href: collectionUrl(baseUrl, layer), rel: "self", type: MEDIA.json, title: layer.title },
      map
        ? {
            href: mapTilesetsUrl(baseUrl, layer),
            rel: REL.tilesetsMap,
            type: MEDIA.json,
            title: "Map tilesets",
          }
        : {
            href: tilesetsUrl(baseUrl, layer),
            rel: REL.tilesetsVector,
            type: MEDIA.json,
            title: "Vector tilesets",
          },
      {
        href: stylesUrl(baseUrl, layer),
        rel: REL.styles,
        type: MEDIA.json,
        title: "Styles",
      },
    ] satisfies Link[],
  };
}

/** The collection's styles (OGC API - Styles shape, D-066). */
export function stylesUrl(baseUrl: string, layer: CachedLayer): string {
  return `${collectionUrl(baseUrl, layer)}/styles`;
}

/** The `.../styles` list: each style with a MapLibre stylesheet link, and the default. */
export function stylesList(
  baseUrl: string,
  layer: CachedLayer,
  styles: readonly { id: string; name: string }[],
): Record<string, unknown> {
  const list = stylesUrl(baseUrl, layer);
  const defaultStyle = styles.find((s) => s.id === layer.defaultStyleId) ?? styles[0];
  return {
    styles: styles.map((s) => ({
      id: s.id,
      title: s.name,
      links: [
        {
          href: `${list}/${encodeURIComponent(s.id)}?f=mapbox`,
          rel: "stylesheet",
          type: MEDIA.mapboxStyle,
          title: s.name,
        },
      ] satisfies Link[],
    })),
    ...(defaultStyle ? { default: defaultStyle.id } : {}),
    links: [{ href: list, rel: "self", type: MEDIA.json, title: "Styles" }] satisfies Link[],
  };
}

/** The `.../tiles` list (OGC API Tiles /req/tilesets-list/tileset-links). */
export function tilesetsList(baseUrl: string, layer: CachedLayer): Record<string, unknown> {
  return {
    links: [
      { href: tilesetsUrl(baseUrl, layer), rel: "self", type: MEDIA.json },
      {
        href: collectionUrl(baseUrl, layer),
        rel: REL.geodata,
        type: MEDIA.json,
        title: layer.title,
      },
    ] satisfies Link[],
    tilesets: [
      {
        title: `${layer.title} (WebMercatorQuad)`,
        dataType: "vector",
        crs: EPSG_3857,
        tileMatrixSetURI: WEB_MERCATOR_QUAD_URI,
        links: [
          {
            href: tilesetUrl(baseUrl, layer),
            rel: "self",
            type: MEDIA.json,
            title: "Tileset metadata",
          },
          tilingSchemeLink(baseUrl),
        ] satisfies Link[],
      },
    ],
  };
}

/** Tileset metadata (TMS 2.0 JSON; OGC API Tiles /req/tileset/description). */
export function tileset(baseUrl: string, layer: CachedLayer): Record<string, unknown> {
  const { min, max } = zoomRange(layer);
  const [w, s, e, n] = bounds(layer);
  const box = { lowerLeft: [w, s], upperRight: [e, n], crs: CRS84 };
  const dimension = geometryDimension(layer.geometryType);
  const self = tilesetUrl(baseUrl, layer);
  return {
    title: layer.title,
    ...optional("description", layer.description),
    ...optional("attribution", layer.attribution),
    ...optional("license", layer.licence),
    dataType: "vector",
    crs: EPSG_3857,
    tileMatrixSetURI: WEB_MERCATOR_QUAD_URI,
    mediaTypes: [MEDIA.mvt],
    tileMatrixSetLimits: tileMatrixSetLimits(servedExtent(layer), min, max),
    boundingBox: box,
    centerPoint: { coordinates: center(layer), crs: CRS84, tileMatrix: String(min) },
    layers: [
      {
        id: layer.slug,
        title: layer.title,
        dataType: "vector",
        ...(dimension === undefined ? {} : { geometryDimension: dimension }),
        minTileMatrix: String(min),
        maxTileMatrix: String(max),
        boundingBox: box,
        propertiesSchema: propertiesSchema(layer),
        links: [
          { href: collectionUrl(baseUrl, layer), rel: REL.geodata, type: MEDIA.json },
        ] satisfies Link[],
      },
    ],
    links: [
      { href: self, rel: "self", type: MEDIA.json, title: "Tileset metadata" },
      { href: `${self}?f=tilejson`, rel: "alternate", type: MEDIA.tilejson, title: "TileJSON" },
      tilingSchemeLink(baseUrl),
      {
        href: collectionUrl(baseUrl, layer),
        rel: REL.geodata,
        type: MEDIA.json,
        title: layer.title,
      },
      {
        href: `${self}/{tileMatrix}/{tileRow}/{tileCol}`,
        rel: "item",
        type: MEDIA.mvt,
        templated: true,
        title: "Mapbox vector tiles",
      },
    ] satisfies Link[],
  };
}

const TILEJSON_FIELD: Record<PropertyKind, string> = {
  integer: "Number",
  number: "Number",
  boolean: "Boolean",
  string: "String",
};

/**
 * TileJSON 3.0.0 for the same tileset. The template uses the OGC order,
 * {z}/{y}/{x}: there is no second z/x/y endpoint (04-tile-request-flow).
 * `query` (`?map=…&token=…`, or empty) carries what the request had in its
 * query string, so map clients keep sending it with every tile.
 */
export function tileJson(baseUrl: string, layer: CachedLayer, query = ""): Record<string, unknown> {
  const { min, max } = zoomRange(layer);
  const fields: Record<string, string> = {};
  for (const a of tileAttributes(layer)) fields[a.name] = TILEJSON_FIELD[propertyKind(a.type)];
  return {
    tilejson: "3.0.0",
    name: layer.title,
    ...optional("description", layer.description),
    ...optional("attribution", layer.attribution),
    scheme: "xyz",
    tiles: [`${tilesetUrl(baseUrl, layer)}/{z}/{y}/{x}${query}`],
    minzoom: min,
    maxzoom: max,
    bounds: bounds(layer),
    center: [...center(layer), min],
    vector_layers: [
      {
        id: layer.slug,
        ...optional("description", layer.description),
        fields,
        minzoom: min,
        maxzoom: max,
      },
    ],
  };
}

/** The `.../map/tiles` list of an imagery raster (D-105). */
export function mapTilesetsList(baseUrl: string, layer: CachedLayer): Record<string, unknown> {
  return {
    links: [
      { href: mapTilesetsUrl(baseUrl, layer), rel: "self", type: MEDIA.json },
      {
        href: collectionUrl(baseUrl, layer),
        rel: REL.geodata,
        type: MEDIA.json,
        title: layer.title,
      },
    ] satisfies Link[],
    tilesets: [
      {
        title: `${layer.title} (WebMercatorQuad)`,
        dataType: "map",
        crs: EPSG_3857,
        tileMatrixSetURI: WEB_MERCATOR_QUAD_URI,
        links: [
          {
            href: mapTilesetUrl(baseUrl, layer),
            rel: "self",
            type: MEDIA.json,
            title: "Tileset metadata",
          },
          tilingSchemeLink(baseUrl),
        ] satisfies Link[],
      },
    ],
  };
}

/**
 * Map tileset metadata of an imagery raster (TMS 2.0 JSON). The tiles are
 * WebP (D-102); each tile answer carries the type its build holds.
 */
export function mapTileset(baseUrl: string, layer: CachedLayer): Record<string, unknown> {
  const { min, max } = zoomRange(layer);
  const [w, s, e, n] = bounds(layer);
  const box = { lowerLeft: [w, s], upperRight: [e, n], crs: CRS84 };
  const self = mapTilesetUrl(baseUrl, layer);
  return {
    title: layer.title,
    ...optional("description", layer.description),
    ...optional("attribution", layer.attribution),
    ...optional("license", layer.licence),
    dataType: "map",
    crs: EPSG_3857,
    tileMatrixSetURI: WEB_MERCATOR_QUAD_URI,
    mediaTypes: [RASTER_TILE_FORMATS[rasterTileFormat(layer)]],
    tileMatrixSetLimits: tileMatrixSetLimits(servedExtent(layer), min, max),
    boundingBox: box,
    centerPoint: { coordinates: center(layer), crs: CRS84, tileMatrix: String(min) },
    links: [
      { href: self, rel: "self", type: MEDIA.json, title: "Tileset metadata" },
      { href: `${self}?f=tilejson`, rel: "alternate", type: MEDIA.tilejson, title: "TileJSON" },
      tilingSchemeLink(baseUrl),
      {
        href: collectionUrl(baseUrl, layer),
        rel: REL.geodata,
        type: MEDIA.json,
        title: layer.title,
      },
      {
        href: `${self}/{tileMatrix}/{tileRow}/{tileCol}`,
        rel: "item",
        type: RASTER_TILE_FORMATS[rasterTileFormat(layer)],
        templated: true,
        title: "Map tiles",
      },
    ] satisfies Link[],
  };
}

/**
 * TileJSON 3.0.0 of a raster layer: imagery's map tiles on /ogc, or a data
 * raster's encoded tiles on /pub with the encoding as kartaCMS extras
 * (`karta:encoding`, D-103). `tiles` is the URL template, credentials included.
 */
export function rasterTileJson(layer: CachedLayer, tiles: string): Record<string, unknown> {
  const { min, max } = zoomRange(layer);
  const encoding = rasterServe(layer) === "dem" ? layer.build?.encoding : undefined;
  return {
    tilejson: "3.0.0",
    name: layer.title,
    ...optional("description", layer.description),
    ...optional("attribution", layer.attribution),
    scheme: "xyz",
    tiles: [tiles],
    minzoom: min,
    maxzoom: max,
    bounds: bounds(layer),
    center: [...center(layer), min],
    format: rasterTileFormat(layer),
    ...(encoding
      ? {
          "karta:tileEncoding": "dem",
          "karta:encoding": {
            scale: encoding.scale,
            offset: encoding.offset,
            ...demFactors(encoding),
          },
        }
      : {}),
  };
}
