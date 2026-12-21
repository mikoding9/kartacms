/**
 * Uploaded rasters in the panel (D-102 to D-106): their kind, the value
 * encoding of data rasters, the tile under a point, and the Reprocess body.
 * Pure: no I/O.
 */
import type { DemEncoding, Layer, RasterInspection, RasterSettings } from "../api/types.ts";

export type RasterKind = RasterSettings["kind"];

/** An uploaded raster (not a remote one). */
export const isUploadedRaster = (layer: Pick<Layer, "kind" | "sourceType">) =>
  layer.kind === "raster" && layer.sourceType === "upload";

/** The kind the current build used; null when unknown. */
export function rasterKind(layer: Pick<Layer, "raster">): RasterKind | null {
  return layer.raster?.settings?.kind ?? null;
}

/** A data raster: its tiles are encoded values (D-103). */
export function isDataRaster(layer: Pick<Layer, "kind" | "sourceType" | "raster" | "build">) {
  if (!isUploadedRaster(layer)) return false;
  if (layer.build?.tileEncoding) return layer.build.tileEncoding === "dem";
  return rasterKind(layer) === "data";
}

/** GET /api/layers/:id/cog/download: a redirect to a signed URL with a filename (D-105). */
export const cogDownloadUrl = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/cog/download`;

export const KIND_LABEL: Record<RasterKind, string> = {
  imagery: "Imagery",
  data: "Data",
  multiband: "Multiband",
};

// ---------------------------------------------------------------------------
// Value encoding (contract "Shared names"): code = R·65536 + G·256 + B, code 0
// is nodata, value = code · scale + offset.

/** The value of one pixel of a data tile, or null for nodata. */
export function decodeValue(
  rgb: readonly [number, number, number],
  encoding: DemEncoding,
): number | null {
  const [r, g, b] = rgb;
  const code = r * 65536 + g * 256 + b;
  if (code === 0) return null;
  return code * encoding.scale + encoding.offset;
}

/** The raster-dem source fields MapLibre needs for this encoding. */
export function demSourceFields(encoding: DemEncoding) {
  return {
    encoding: "custom" as const,
    redFactor: 65536 * encoding.scale,
    greenFactor: 256 * encoding.scale,
    blueFactor: encoding.scale,
    baseShift: -encoding.offset,
  };
}

/** "≈ 1,234.57": six significant digits, as the tile is an approximation (D-104). */
export function formatValue(value: number): string {
  return `≈ ${value.toLocaleString(undefined, { maximumSignificantDigits: 6 })}`;
}

// ---------------------------------------------------------------------------
// Tiles (Web Mercator, 256 px).

export const TILE_SIZE = 256;

export interface TilePixel {
  z: number;
  x: number;
  y: number;
  /** The pixel inside the tile, 0 to 255. */
  px: number;
  py: number;
}

/** The tile and pixel under a WGS84 point at tile zoom `z`; null outside the Mercator square. */
export function tilePixelAt(lng: number, lat: number, z: number): TilePixel | null {
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lat) > 85.0511287798) return null;
  const n = 2 ** z;
  const sin = Math.sin((lat * Math.PI) / 180);
  const worldX = ((lng + 180) / 360) * n;
  const worldY = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * n;
  const x = Math.floor(worldX);
  const y = Math.floor(worldY);
  if (x < 0 || y < 0 || x >= n || y >= n) return null;
  const px = Math.min(TILE_SIZE - 1, Math.floor((worldX - x) * TILE_SIZE));
  const py = Math.min(TILE_SIZE - 1, Math.floor((worldY - y) * TILE_SIZE));
  return { z, x, y, px, py };
}

/**
 * The zoom of the 256 px tiles MapLibre shows at map zoom `zoom`: raster sources
 * round, and their zoom is one above the map's (512 px) zoom. Clamped to the source.
 */
export function tileZoomFor(zoom: number, minZoom: number, maxZoom: number): number {
  return Math.min(maxZoom, Math.max(minZoom, Math.round(zoom + 1)));
}

/** A tile URL from a `{z}/{x}/{y}` template. */
export function tileUrl(template: string, tile: Pick<TilePixel, "z" | "x" | "y">): string {
  return template
    .replace("{z}", String(tile.z))
    .replace("{x}", String(tile.x))
    .replace("{y}", String(tile.y));
}

// ---------------------------------------------------------------------------
// Reprocess (POST /api/layers/:id/reprocess).

export interface ReprocessDraft {
  kind: RasterKind;
  /** data: the band, 1-based, as text. */
  band: string;
  elevation: boolean;
  /** data: class codes, never blended (D-103). Not with elevation. */
  categorical: boolean;
  /** multiband: red, green and blue bands, 1-based, as text. */
  bands: [string, string, string];
  stretch: "minmax" | "percent";
  /** Empty keeps the file's nodata. */
  nodata: string;
}

export function draftFrom(settings: RasterSettings | null | undefined): ReprocessDraft {
  const bands = settings?.bands ?? [1, 2, 3];
  return {
    kind: settings?.kind ?? "imagery",
    band: String(settings?.band ?? 1),
    elevation: settings?.elevation ?? false,
    categorical: settings?.categorical ?? false,
    bands: [String(bands[0] ?? 1), String(bands[1] ?? 2), String(bands[2] ?? 3)],
    stretch: settings?.stretch ?? "percent",
    nodata: settings?.nodata == null ? "" : String(settings.nodata),
  };
}

/** GDAL's complex types hold no single number per pixel. */
const isNumericType = (type: string) => !/^C(Int|Float)/i.test(type);

export type ReprocessErrors = Partial<Record<"kind" | "band" | "bands" | "nodata", string>>;

/** The settings to send, or what is wrong with the draft (checked against the inspection). */
export function reprocessSettings(
  draft: ReprocessDraft,
  inspection: RasterInspection | null | undefined,
): { settings: RasterSettings } | { errors: ReprocessErrors } {
  const errors: ReprocessErrors = {};
  const bands = inspection?.bands ?? [];
  const count = bands.length;
  const bandNumber = (text: string): number | null => {
    const value = Number(text);
    if (text.trim() === "" || !Number.isInteger(value) || value < 1) return null;
    if (count > 0 && value > count) return null;
    return value;
  };
  const range = count > 0 ? `Choose a band from 1 to ${count}.` : "Choose a band from 1.";

  const settings: RasterSettings = { kind: draft.kind };
  if (draft.kind === "imagery") {
    const paletted = count === 1 && bands[0]?.hasColorTable === true;
    if (count > 0 && count < 3 && !paletted) {
      errors.kind = "Imagery needs 3 or 4 bands, or one band with a colour table.";
    }
  } else if (draft.kind === "data") {
    const band = bandNumber(draft.band);
    if (band === null) errors.band = range;
    else if (!isNumericType(bands[band - 1]?.type ?? "")) {
      errors.band = "This band does not hold plain numbers.";
    } else {
      settings.band = band;
      settings.elevation = draft.elevation && !draft.categorical;
      if (draft.categorical) settings.categorical = true;
    }
  } else {
    const chosen = draft.bands.map(bandNumber);
    if (chosen.some((band) => band === null)) errors.bands = range;
    else {
      settings.bands = chosen as [number, number, number];
      settings.stretch = draft.stretch;
    }
  }
  if (draft.nodata.trim() !== "") {
    const nodata = Number(draft.nodata);
    if (!Number.isFinite(nodata)) errors.nodata = "Enter a number, or leave it empty.";
    else settings.nodata = nodata;
  }
  return Object.keys(errors).length > 0 ? { errors } : { settings };
}

/** "Data, band 1, elevation" and the like. */
export function describeSettings(settings: RasterSettings | null | undefined): string {
  if (!settings) return "—";
  const parts: string[] = [KIND_LABEL[settings.kind] ?? settings.kind];
  if (settings.kind === "data") {
    parts.push(`band ${settings.band ?? 1}`);
    if (settings.elevation) parts.push("elevation");
    if (settings.categorical) parts.push("categories");
  } else if (settings.kind === "multiband") {
    parts.push(`bands ${(settings.bands ?? [1, 2, 3]).join(", ")}`);
    parts.push(settings.stretch === "minmax" ? "min/max stretch" : "2–98 % stretch");
  }
  if (settings.nodata != null) parts.push(`nodata ${settings.nodata}`);
  return parts.join(", ");
}

/**
 * A data raster's range and encoding for its style editor: the encoded band's
 * statistics, else the inspected band's; null for other layers.
 */
export function dataRange(
  layer: Pick<Layer, "kind" | "sourceType" | "raster" | "build">,
): { min: number; max: number; encoding: DemEncoding | null } | null {
  if (!isDataRaster(layer)) return null;
  const raster = layer.raster;
  const band = raster?.inspection.bands[(raster.settings.band ?? 1) - 1];
  const min = raster?.statistics?.min ?? band?.min ?? 0;
  const max = raster?.statistics?.max ?? band?.max ?? 1;
  return { min, max, encoding: layer.build?.encoding ?? null };
}
