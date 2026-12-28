/**
 * Uploaded raster layers on the tile routes (D-102, D-105). Imagery is served
 * as OGC API Tiles map tiles under /ogc; data rasters, whose tiles hold
 * encoded values rather than a picture, on /pub. Both are read by range from
 * the build's display tiles (src/tiles/pmtiles.ts), with the access rules of
 * published layers.
 */
import type { CachedLayer, CachedMap } from "../catalog/cache.js";
import { builtTileCacheControl, isPublicRead } from "./access.js";
import type { TileResult } from "./types.js";

/** How a raster layer is served: imagery as map tiles, dem as encoded values. */
export type RasterServe = "imagery" | "dem";

/**
 * An uploaded raster layer's kind of tiles, from its build in the catalog;
 * undefined for every other layer (vector and remote ones).
 */
export function rasterServe(layer: CachedLayer): RasterServe | undefined {
  if (layer.kind !== "raster" || layer.sourceType === "remote") return undefined;
  const build = layer.build;
  if (build?.format !== "cog" || !build.tilesKey) return undefined;
  return build.tileEncoding === "dem" ? "dem" : "imagery";
}

/** The image formats raster display tiles come in (the PMTiles tile types). */
export const RASTER_TILE_FORMATS = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
} as const;
export type RasterTileFormat = keyof typeof RASTER_TILE_FORMATS;

/**
 * A raster layer's tile format, as the worker recorded it from the PMTiles
 * header in `layers.raster.tileFormat`: PNG where tiles must be exact (data
 * values, palette classes), WebP otherwise. WebP when it is missing.
 */
export function rasterTileFormat(layer: CachedLayer): RasterTileFormat {
  const format = (layer.raster as { tileFormat?: unknown } | null | undefined)?.tileFormat;
  return typeof format === "string" && Object.hasOwn(RASTER_TILE_FORMATS, format)
    ? (format as RasterTileFormat)
    : "webp";
}

/**
 * The headers and status of a raster tile answer (D-079): a weak ETag from the
 * build and the tile, `no-cache` unless the address names the build (D-242), `Vary: Authorization` for private reads. A
 * missing tile is the caller's 404.
 */
export function rasterTileAnswer(
  tile: TileResult,
  layer: CachedLayer,
  via: CachedMap | undefined,
  asked?: string | undefined,
): { status: 200 | 304; headers: Record<string, string>; body: Uint8Array | null } {
  const headers: Record<string, string> = {
    ETag: tile.etag,
    "Cache-Control": builtTileCacheControl(layer, via, tile.build, asked),
  };
  if (!isPublicRead(layer, via)) headers.Vary = "Authorization";
  if (tile.build) headers["X-Karta-Build"] = tile.build;
  if (tile.notModified) return { status: 304, headers, body: null };
  headers["Content-Type"] = tile.contentType ?? "application/octet-stream";
  return { status: 200, headers, body: tile.bytes };
}

/** MapLibre's `encoding: "custom"` factors for a dem build's encoding (D-103). */
export function demFactors(encoding: { scale: number; offset: number }): {
  redFactor: number;
  greenFactor: number;
  blueFactor: number;
  baseShift: number;
} {
  return {
    redFactor: 65536 * encoding.scale,
    greenFactor: 256 * encoding.scale,
    blueFactor: encoding.scale,
    baseShift: -encoding.offset,
  };
}
