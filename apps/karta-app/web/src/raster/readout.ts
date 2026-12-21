/**
 * The value under the cursor of a data raster (D-104): the tile the map shows
 * at that point is fetched (the same URL as the map's, so usually from the
 * browser's cache), its pixel read and decoded with the layer's encoding.
 * Approximate: it is the value at the zoom shown.
 */
import type { DemEncoding } from "../api/types.ts";
import { isKartaUrl } from "../map/transformRequest.ts";
import { decodeValue, tilePixelAt, tileUrl, tileZoomFor } from "./raster.ts";

/** Tiles kept decoded; a few screens' worth. */
const MAX_TILES = 48;

type Pixels = { width: number; data: Uint8ClampedArray } | null;

export interface ValueSource {
  /** The `{z}/{x}/{y}` template of the layer's tiles. */
  template: string;
  minZoom: number;
  maxZoom: number;
}

/** Decodes a tile image into its RGBA pixels, without colour or alpha changes. */
async function decodeImage(blob: Blob): Promise<Pixels> {
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  const canvas =
    typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(bitmap.width, bitmap.height)
      : Object.assign(document.createElement("canvas"), {
          width: bitmap.width,
          height: bitmap.height,
        });
  const context = canvas.getContext("2d", { willReadFrequently: true }) as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!context) return null;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const image = context.getImageData(0, 0, canvas.width, canvas.height, {
    colorSpace: "srgb",
  });
  return { width: image.width, data: image.data };
}

export function createValueReader(getToken: () => string | undefined) {
  const tiles = new Map<string, Promise<Pixels>>();

  function load(url: string): Promise<Pixels> {
    const cached = tiles.get(url);
    if (cached) {
      // Most recently used last.
      tiles.delete(url);
      tiles.set(url, cached);
      return cached;
    }
    const token = getToken();
    const headers: Record<string, string> =
      token && isKartaUrl(url) ? { Authorization: `Bearer ${token}` } : {};
    const promise = fetch(url, { headers })
      .then(async (response) => (response.ok ? decodeImage(await response.blob()) : null))
      .catch(() => null);
    tiles.set(url, promise);
    // A failure is not kept, so it is tried again later.
    void promise.then((pixels) => {
      if (pixels === null && tiles.get(url) === promise) tiles.delete(url);
    });
    while (tiles.size > MAX_TILES) {
      const oldest = tiles.keys().next().value;
      if (oldest === undefined) break;
      tiles.delete(oldest);
    }
    return promise;
  }

  /** The value at a point at map zoom `zoom`; null on nodata, outside the data or on failure. */
  async function valueAt(
    source: ValueSource,
    encoding: DemEncoding,
    lng: number,
    lat: number,
    zoom: number,
  ): Promise<number | null> {
    const z = tileZoomFor(zoom, source.minZoom, source.maxZoom);
    const pixel = tilePixelAt(lng, lat, z);
    if (!pixel) return null;
    const pixels = await load(
      new URL(tileUrl(source.template, pixel), window.location.origin).href,
    );
    if (!pixels) return null;
    // Tiles are 256 px; a larger image is scaled to it.
    const scale = pixels.width / 256;
    const index = (Math.floor(pixel.py * scale) * pixels.width + Math.floor(pixel.px * scale)) * 4;
    const { data } = pixels;
    if (index + 2 >= data.length) return null;
    return decodeValue([data[index] ?? 0, data[index + 1] ?? 0, data[index + 2] ?? 0], encoding);
  }

  return { valueAt, clear: () => tiles.clear() };
}
