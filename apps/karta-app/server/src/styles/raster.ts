/**
 * The MapLibre source of an uploaded raster layer in a style (D-095, D-104).
 * Pure. Imagery is a `raster` source on its /ogc map tiles; a data raster a
 * `raster-dem` source on its /pub tiles, decoded with `encoding: "custom"`
 * and the factors of its build's encoding (D-103).
 */
import type {
  RasterDEMSourceSpecification,
  RasterSourceSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import type { CachedLayer } from "../catalog/cache.js";
import { servedExtent, zoomRange } from "../ogc/tileset.js";
import { WEB_MERCATOR_QUAD_ID } from "../ogc/tms.js";
import { demFactors, rasterServe } from "../tiles/raster.js";
import { clampBounds, validExtent } from "./assemble.js";
import { proxyTilesUrl } from "./remote.js";

/** Raster display tiles are 256 px (D-102). */
export const RASTER_TILE_SIZE = 256;

/** An imagery raster's map tile URL template on /ogc, in MapLibre's {z}/{x}/{y} form. */
export function mapTilesUrl(ogcBaseUrl: string, slug: string, query: string): string {
  return `${ogcBaseUrl.replace(/\/+$/, "")}/collections/${encodeURIComponent(slug)}/map/tiles/${WEB_MERCATOR_QUAD_ID}/{z}/{y}/{x}${query}`;
}

/** A data raster's tile URL template on /pub: the route proxied remote layers use (D-105). */
export const demTilesUrl = proxyTilesUrl;

/**
 * The tile URL of an uploaded raster layer, by its kind; undefined for other
 * layers. `query` carries the map and the query credentials.
 */
export function rasterTilesUrl(
  layer: CachedLayer,
  urls: { ogcBaseUrl: string; pubBaseUrl: string },
  query: string,
): string | undefined {
  const serve = rasterServe(layer);
  if (serve === "imagery") return mapTilesUrl(urls.ogcBaseUrl, layer.slug, query);
  if (serve === "dem") return demTilesUrl(urls.pubBaseUrl, layer.slug, query);
  return undefined;
}

/** The source of an uploaded raster layer; undefined for other layers. */
export function rasterSource(
  layer: CachedLayer,
  tilesUrl: string,
): RasterSourceSpecification | RasterDEMSourceSpecification | undefined {
  const serve = rasterServe(layer);
  if (!serve) return undefined;
  // The build's zooms and bounds (D-079): MapLibre overzooms past the maximum.
  const { min, max } = zoomRange(layer);
  const bounds = validExtent(servedExtent(layer));
  const common = {
    tiles: [tilesUrl],
    tileSize: RASTER_TILE_SIZE,
    minzoom: min,
    maxzoom: max,
    ...(bounds ? { bounds: clampBounds(bounds) } : {}),
    ...(layer.attribution ? { attribution: layer.attribution } : {}),
  };
  const encoding = layer.build?.encoding;
  if (serve === "dem" && encoding) {
    return { type: "raster-dem", encoding: "custom", ...demFactors(encoding), ...common };
  }
  return { type: "raster", ...common };
}
