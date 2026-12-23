/** The /ogc landing page, conformance declaration and tiling scheme list. */
import { PRODUCT_NAME } from "../brand.js";
import { href, type Link, MEDIA, REL } from "./links.js";
import { EPSG_3857, WEB_MERCATOR_QUAD_ID, WEB_MERCATOR_QUAD_URI } from "./tms.js";

/**
 * Conformance classes this API implements. Declared only for what is served:
 * no HTML, no dataset tilesets (/tiles: the landing page must not link a
 * `tilesets-*` relation either), no collections selection, no datetime.
 */
export const CONFORMS_TO = [
  // OGC API - Common - Part 1: Core (OGC 19-072).
  "http://www.opengis.net/spec/ogcapi-common-1/1.0/conf/core",
  "http://www.opengis.net/spec/ogcapi-common-1/1.0/conf/landing-page",
  "http://www.opengis.net/spec/ogcapi-common-1/1.0/conf/json",
  "http://www.opengis.net/spec/ogcapi-common-1/1.0/conf/oas30",
  // OGC API - Common - Part 2: Geospatial data (/collections); geodata-tilesets depends on it.
  "http://www.opengis.net/spec/ogcapi-common-2/1.0/conf/collections",
  // OGC API - Tiles - Part 1: Core (OGC 20-057).
  "http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/core",
  "http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/tileset",
  "http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/tilesets-list",
  "http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/geodata-tilesets",
  "http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/mvt",
  "http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/oas30",
  // OGC Two Dimensional Tile Matrix Set and Tile Set Metadata 2.0 (OGC 17-083r4), JSON encodings.
  "http://www.opengis.net/spec/tms/2.0/conf/tilematrixset",
  "http://www.opengis.net/spec/tms/2.0/conf/json-tilematrixset",
  "http://www.opengis.net/spec/tms/2.0/conf/tilesetmetadata",
  "http://www.opengis.net/spec/tms/2.0/conf/json-tilesetmetadata",
  "http://www.opengis.net/spec/tms/2.0/conf/tilematrixsetlimits",
  "http://www.opengis.net/spec/tms/2.0/conf/json-tilematrixsetlimits",
  // OGC API - Features (D-088): Part 1 Core, GeoJSON and OpenAPI 3.0; Part 2
  // CRS; Part 3 Queryables and Queryables as Query Parameters. No HTML.
  "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/core",
  "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/geojson",
  "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/oas30",
  "http://www.opengis.net/spec/ogcapi-features-2/1.0/conf/crs",
  "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/queryables",
  "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/queryables-query-parameters",
  "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter",
  "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/features-filter",
  // Common Query Language (CQL2) 1.0 (OGC 21-065r2), the classes of `filter` (D-162).
  "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text",
  "http://www.opengis.net/spec/cql2/1.0/conf/cql2-json",
  "http://www.opengis.net/spec/cql2/1.0/conf/basic-cql2",
  "http://www.opengis.net/spec/cql2/1.0/conf/advanced-comparison-operators",
  "http://www.opengis.net/spec/cql2/1.0/conf/basic-spatial-functions",
  "http://www.opengis.net/spec/cql2/1.0/conf/basic-spatial-functions-plus",
  // OGC API - Styles (draft), read-only, per collection (D-066).
  "http://www.opengis.net/spec/ogcapi-styles-1/0.0/conf/core",
  "http://www.opengis.net/spec/ogcapi-styles-1/0.0/conf/mapbox-styles",
];

export function landingPage(baseUrl: string): Record<string, unknown> {
  const root = baseUrl.replace(/\/+$/, "");
  const conformance = href(root, "conformance");
  const collections = href(root, "collections");
  return {
    title: PRODUCT_NAME,
    description: `Vector tiles, map tiles of imagery rasters, and features of the layers published by this ${PRODUCT_NAME} instance (OGC API - Tiles and Features).`,
    links: [
      { href: root, rel: "self", type: MEDIA.json, title: "This document" },
      {
        href: href(root, "api"),
        rel: "service-desc",
        type: MEDIA.openapi,
        title: "API definition",
      },
      {
        href: conformance,
        rel: REL.conformance,
        type: MEDIA.json,
        title: "Conformance declaration",
      },
      // Short forms, for clients written against OGC API - Features Part 1.
      { href: conformance, rel: "conformance", type: MEDIA.json, title: "Conformance declaration" },
      { href: collections, rel: REL.data, type: MEDIA.json, title: "Collections" },
      { href: collections, rel: "data", type: MEDIA.json, title: "Collections" },
      {
        href: href(root, "tileMatrixSets"),
        rel: REL.tilingSchemes,
        type: MEDIA.json,
        title: "Tiling schemes",
      },
    ] satisfies Link[],
  };
}

export function conformance(): { conformsTo: string[] } {
  return { conformsTo: [...CONFORMS_TO] };
}

export function tileMatrixSets(baseUrl: string): Record<string, unknown> {
  const self = href(baseUrl, "tileMatrixSets");
  return {
    links: [{ href: self, rel: "self", type: MEDIA.json }] satisfies Link[],
    tileMatrixSets: [
      {
        id: WEB_MERCATOR_QUAD_ID,
        title: "Google Maps Compatible for the World",
        uri: WEB_MERCATOR_QUAD_URI,
        crs: EPSG_3857,
        links: [
          { href: `${self}/${WEB_MERCATOR_QUAD_ID}`, rel: "self", type: MEDIA.json },
          { href: `${self}/${WEB_MERCATOR_QUAD_ID}`, rel: REL.tilingScheme, type: MEDIA.json },
        ] satisfies Link[],
      },
    ],
  };
}
