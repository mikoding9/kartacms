/**
 * OGC API - Features documents (D-088): what a feature collection adds to its
 * collection document, the queryables, and the GeoJSON responses assembled as
 * text around the JSON PostgreSQL built (D-087).
 */
import { attributeKind } from "@karta/job-types/row-rule";
import type { CachedLayer } from "../catalog/cache.js";
import { epsgUri } from "../data/crs.js";
import { queryableAttributes } from "../data/params.js";
import { href, type Link, MEDIA, REL } from "./links.js";
import { collectionUrl } from "./tileset.js";

/** Gregorian calendar, the temporal reference system of OGC API - Features. */
const GREGORIAN = "http://www.opengis.net/def/uom/ISO-8601/0/Gregorian";

/** Vector layers from a table or an upload; remote and raster layers have no features. */
export function isFeatureCollection(layer: CachedLayer): boolean {
  return (
    layer.kind === "vector" &&
    layer.sourceTable !== null &&
    layer.sourceSchema !== null &&
    layer.geometryColumn !== null &&
    layer.srid !== null
  );
}

export function itemsUrl(baseUrl: string, layer: CachedLayer): string {
  return `${collectionUrl(baseUrl, layer)}/items`;
}

export function queryablesUrl(baseUrl: string, layer: CachedLayer): string {
  return `${collectionUrl(baseUrl, layer)}/queryables`;
}

/**
 * The fields and links a feature collection adds to its collection document.
 * `crs` is the collection's list (featureCrs); `temporal` its time extent.
 */
export function featureCollectionFields(
  baseUrl: string,
  layer: CachedLayer,
  crs: readonly string[],
  temporal: [string | null, string | null] | null,
): { fields: Record<string, unknown>; links: Link[] } {
  return {
    fields: {
      itemType: "feature",
      crs: [...crs],
      ...(layer.srid !== null ? { storageCrs: epsgUri(layer.srid) } : {}),
      ...(temporal ? { temporal: { interval: [temporal], trs: GREGORIAN } } : {}),
    },
    links: [
      { href: itemsUrl(baseUrl, layer), rel: "items", type: MEDIA.geojson, title: "Features" },
      {
        href: queryablesUrl(baseUrl, layer),
        rel: REL.queryables,
        type: MEDIA.schemaJson,
        title: "Queryables",
      },
    ],
  };
}

/**
 * Adds a feature collection's fields to a collection document from
 * `collection()` (src/ogc/tileset.ts): the tiles links and fields stay.
 */
export function withFeatures(
  doc: Record<string, unknown>,
  extra: { fields: Record<string, unknown>; links: Link[] },
): Record<string, unknown> {
  const { temporal, ...fields } = extra.fields;
  const extent = (doc.extent ?? undefined) as Record<string, unknown> | undefined;
  return {
    ...doc,
    ...fields,
    ...(temporal || extent ? { extent: { ...extent, ...(temporal ? { temporal } : {}) } } : {}),
    links: [...((doc.links as Link[] | undefined) ?? []), ...extra.links],
  };
}

const INTEGER_TYPES = new Set(["smallint", "integer", "bigint"]);

type QueryableSchema = { type: string; format?: string };

/** The JSON Schema of one queryable attribute, by its kind. */
function attributeSchema(pgType: string): QueryableSchema | undefined {
  switch (attributeKind(pgType)) {
    case "number":
      return {
        type: INTEGER_TYPES.has(pgType.trim().toLowerCase()) ? "integer" : "number",
      };
    case "text":
      return { type: "string" };
    case "uuid":
      return { type: "string", format: "uuid" };
    case "boolean":
      return { type: "boolean" };
    case "date":
      return { type: "string", format: "date" };
    case "timestamp":
    case "timestamptz":
      return { type: "string", format: "date-time" };
    default:
      return undefined;
  }
}

/** `geometry-<type>` for a PostGIS geometry type (Part 3, 6.3); `geometry-any` otherwise. */
export function geometryFormat(geometryType: string | null): string {
  const base = (geometryType ?? "")
    .trim()
    .replace(/(ZM|Z|M)$/i, "")
    .toLowerCase();
  const known = [
    "point",
    "multipoint",
    "linestring",
    "multilinestring",
    "polygon",
    "multipolygon",
    "geometrycollection",
  ];
  return known.includes(base) ? `geometry-${base}` : "geometry-any";
}

/** The queryables (OGC API - Features Part 3), a JSON Schema 2020-12 document. */
export function queryables(baseUrl: string, layer: CachedLayer): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const fields = new Map(layer.fields.map((f) => [f.name, f]));
  for (const a of queryableAttributes(layer)) {
    const schema = attributeSchema(a.type);
    if (!schema) continue;
    // The field's label and description (D-158); the name stays the key.
    const field = fields.get(a.name);
    properties[a.name] = {
      title: field?.label ?? a.name,
      ...schema,
      ...(field?.description ? { description: field.description } : {}),
    };
  }
  const geometry = layer.geometryColumn ?? "geometry";
  if (!(geometry in properties)) {
    properties[geometry] = {
      title: geometry,
      format: geometryFormat(layer.geometryType),
      "x-ogc-role": "primary-geometry",
    };
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: queryablesUrl(baseUrl, layer),
    type: "object",
    title: layer.title,
    properties,
    additionalProperties: false,
  };
}

/**
 * The items response, assembled as text around the features PostgreSQL
 * built (D-087), so the page is never parsed again here. Without
 * `timeStamp`, for the ETag: the same page has the same tag on every request.
 */
export function featureCollectionText(
  featuresJson: string,
  numberReturned: number,
  links: readonly Link[],
): { body: (timeStamp: string) => string; stable: string } {
  const head = `{"type":"FeatureCollection","features":${featuresJson},"numberReturned":${numberReturned},`;
  const tail = `"links":${JSON.stringify(links)}}`;
  return {
    body: (timeStamp) => `${head}"timeStamp":${JSON.stringify(timeStamp)},${tail}`,
    stable: head + tail,
  };
}

/** A Feature's JSON text with links added after its last member. */
export function featureText(featureJson: string, links: readonly Link[]): string {
  const text = featureJson.trimEnd();
  if (!text.endsWith("}")) throw new Error("The feature is not a JSON object.");
  const open = text.slice(0, -1).trimEnd();
  return `${open}${open.endsWith("{") ? "" : ","}"links":${JSON.stringify(links)}}`;
}

/**
 * The URL of this items page with `cursor` replaced, for `next` and `prev`.
 * The other parameters stay as the request gave them, `map`, `token` and
 * `api_key` included, so a client that sent its credential in the query
 * keeps it. A header credential is never in the query, so never in a link.
 */
export function pageUrl(base: string, search: URLSearchParams, cursor: string | undefined): string {
  const params = new URLSearchParams();
  for (const [k, v] of search) if (k !== "cursor") params.append(k, v);
  if (cursor !== undefined) params.append("cursor", cursor);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

/** The links of an items page. `query` carries `map` and query credentials to the collection. */
export function itemsLinks(
  baseUrl: string,
  layer: CachedLayer,
  search: URLSearchParams,
  page: { next?: string | undefined; prev?: string | undefined },
  query: string,
): Link[] {
  const items = itemsUrl(baseUrl, layer);
  const links: Link[] = [
    {
      href: pageUrl(items, search, search.get("cursor") ?? undefined),
      rel: "self",
      type: MEDIA.geojson,
      title: "This page",
    },
    {
      href: `${collectionUrl(baseUrl, layer)}${query}`,
      rel: "collection",
      type: MEDIA.json,
      title: layer.title,
    },
  ];
  if (page.next !== undefined) {
    links.push({
      href: pageUrl(items, search, page.next),
      rel: "next",
      type: MEDIA.geojson,
      title: "Next page",
    });
  }
  if (page.prev !== undefined) {
    links.push({
      href: pageUrl(items, search, page.prev),
      rel: "prev",
      type: MEDIA.geojson,
      title: "Previous page",
    });
  }
  return links;
}

/** The links of one feature. */
export function itemLinks(
  baseUrl: string,
  layer: CachedLayer,
  featureId: string,
  search: URLSearchParams,
  query: string,
): Link[] {
  const self = href(itemsUrl(baseUrl, layer), featureId);
  const q = search.toString();
  return [
    { href: q ? `${self}?${q}` : self, rel: "self", type: MEDIA.geojson, title: "This feature" },
    {
      href: `${collectionUrl(baseUrl, layer)}${query}`,
      rel: "collection",
      type: MEDIA.json,
      title: layer.title,
    },
  ];
}
