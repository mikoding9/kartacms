/** Links, link relations and media types of the /ogc surface. */

export interface Link {
  href: string;
  rel: string;
  type?: string;
  title?: string;
  templated?: boolean;
}

const OGC_REL = "http://www.opengis.net/def/rel/ogc/1.0";

/** OGC link relations (OGC Naming Authority register, http://www.opengis.net/def/rel/ogc/1.0/). */
export const REL = {
  conformance: `${OGC_REL}/conformance`,
  data: `${OGC_REL}/data`,
  geodata: `${OGC_REL}/geodata`,
  dataset: `${OGC_REL}/dataset`,
  tilingSchemes: `${OGC_REL}/tiling-schemes`,
  tilingScheme: `${OGC_REL}/tiling-scheme`,
  tilesetsVector: `${OGC_REL}/tilesets-vector`,
  /** Map tilesets of a collection: imagery rasters (D-105). */
  tilesetsMap: `${OGC_REL}/tilesets-map`,
  /** OGC API - Styles: a collection's styles (D-066). */
  styles: `${OGC_REL}/styles`,
  /** OGC API - Features Part 3: a collection's queryables (D-088). */
  queryables: `${OGC_REL}/queryables`,
} as const;

export const MEDIA = {
  json: "application/json",
  openapi: "application/vnd.oai.openapi+json;version=3.0",
  mvt: "application/vnd.mapbox-vector-tile",
  tilejson: "application/vnd.mapbox.tile+json",
  /** A MapLibre / Mapbox GL style (OGC API - Styles "mapbox-styles"). */
  mapboxStyle: "application/vnd.mapbox.style+json",
  /** OGC API - Features items (GeoJSON, RFC 7946). */
  geojson: "application/geo+json",
  /** JSON Schema documents: queryables (OGC API - Features Part 3). */
  schemaJson: "application/schema+json",
} as const;

/** Joins the public /ogc URL and a path; path segments from data are encoded. */
export function href(baseUrl: string, ...segments: string[]): string {
  return `${baseUrl.replace(/\/+$/, "")}${segments.map((s) => `/${encodeURIComponent(s)}`).join("")}`;
}
