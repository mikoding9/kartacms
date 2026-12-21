/**
 * The MapLibre source of a remote layer in a style (D-095). Pure.
 *
 * - Proxied, any protocol: kartaCMS's own tiles at
 *   `/pub/layers/<slug>/tiles/{z}/{x}/{y}`, with the credentials the tile path
 *   reads (D-092).
 * - Unproxied: the remote address itself. Credentials are never added to it,
 *   and it never holds a secret (D-093). TileJSON and PMTiles point at the
 *   document or the file (`pmtiles://`, which the SPA and viewer register).
 */
import type {
  RasterSourceSpecification,
  SourceSpecification,
  VectorSourceSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import type { CachedLayer, CachedRemote } from "../catalog/cache.js";
import { zoomRange } from "../ogc/tileset.js";
import { clampBounds, validExtent } from "./assemble.js";

/** The proxied tile URL template of a layer; `query` carries the map and query credentials. */
export function proxyTilesUrl(pubBaseUrl: string, slug: string, query: string): string {
  return `${pubBaseUrl.replace(/\/+$/, "")}/layers/${encodeURIComponent(slug)}/tiles/{z}/{x}/{y}${query}`;
}

/**
 * The source of a remote layer. `proxiedTilesUrl` is used only when the proxy
 * is on (see proxyTilesUrl).
 */
export function remoteSource(
  layer: CachedLayer & { remote: CachedRemote },
  proxiedTilesUrl: string,
): SourceSpecification {
  const { remote } = layer;
  const type = layer.kind === "raster" ? "raster" : "vector";
  const { min, max } = zoomRange(layer);
  const bounds = validExtent(layer.extent ?? remote.options.bounds);
  const attribution = layer.attribution ?? remote.options.attribution;
  // Vector sources have no tileSize in the style spec: MapLibre takes 512.
  const tileSize = remote.options.tileSize ?? 256;
  const common = {
    minzoom: min,
    maxzoom: max,
    ...(bounds ? { bounds: clampBounds(bounds) } : {}),
    ...(attribution ? { attribution } : {}),
  };

  if (remote.proxy) {
    // The proxy fills {-y} or the bounding box itself: the client asks plain XYZ.
    return type === "raster"
      ? ({ type, tiles: [proxiedTilesUrl], tileSize, ...common } as RasterSourceSpecification)
      : ({ type, tiles: [proxiedTilesUrl], ...common } as VectorSourceSpecification);
  }

  switch (remote.protocol) {
    case "tilejson":
      return { type, url: remote.url } as SourceSpecification;
    case "pmtiles":
      return { type, url: `pmtiles://${remote.urlTemplate}` } as SourceSpecification;
    default: {
      // `{-y}` (a TMS row) is MapLibre's scheme "tms"; WMS keeps {bbox-epsg-3857}.
      const tms = remote.urlTemplate.includes("{-y}") || remote.options.scheme === "tms";
      const tiles = [remote.urlTemplate.replaceAll("{-y}", "{y}")];
      const scheme = tms ? { scheme: "tms" as const } : {};
      return type === "raster"
        ? ({ type, tiles, tileSize, ...scheme, ...common } as RasterSourceSpecification)
        : ({ type, tiles, ...scheme, ...common } as VectorSourceSpecification);
    }
  }
}

/** Whether a catalog layer is remote, with its source. */
export function isRemote(layer: CachedLayer): layer is CachedLayer & { remote: CachedRemote } {
  return layer.sourceType === "remote" && layer.remote !== undefined;
}
