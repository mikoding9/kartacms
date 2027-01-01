/**
 * What an upload's file may be and how it is sent: formats, names, sizes and parts.
 * Nothing here asks the database or storage.
 */
import { ApiError } from "../errors.js";
import { sizeText } from "./limit.js";
import type { NewUpload, UploadKind, UploadPlan, UploadSettings } from "./types.js";

/**
 * Formats vector ingest accepts (D-059): CSV, KML and KMZ too (D-119). The
 * worker checks the real format.
 */
export const VECTOR_EXTENSIONS = [
  ".gpkg",
  ".geojson",
  ".json",
  ".fgb",
  ".zip",
  ".csv",
  ".kml",
  ".kmz",
] as const;
/**
 * Rasters (D-106): GeoTIFF (COG and BigTIFF included), JPEG 2000, ERDAS
 * Imagine and ASCII Grid. A zip is vector unless completed as a raster. The
 * worker checks the real driver.
 */
export const RASTER_EXTENSIONS = [".tif", ".tiff", ".jp2", ".img", ".asc"] as const;
/** Every extension an upload may have. */
export const UPLOAD_EXTENSIONS = [...VECTOR_EXTENSIONS, ...RASTER_EXTENSIONS] as const;

/**
 * The kind of an upload, from its extension and the kind the panel asked
 * for. A raster extension is always raster; a zip is raster only when asked;
 * anything else is vector. A kind that does not fit the file is refused.
 */
export function uploadKind(filename: string, asked?: UploadKind | undefined): UploadKind {
  const ext = extensionOf(filename);
  const raster = (RASTER_EXTENSIONS as readonly string[]).includes(ext);
  if (raster) {
    if (asked === "vector") {
      throw new ApiError(400, "invalid_kind", `A ${ext} file is a raster, not vector data.`);
    }
    return "raster";
  }
  if (ext === ".zip") return asked ?? "vector";
  if (asked === "raster") {
    throw new ApiError(
      400,
      "invalid_kind",
      `A ${ext || "file without an extension"} is not a raster.`,
    );
  }
  return "vector";
}
/** Files above this use a multipart upload (D-060). */
export const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
/** Default part size (D-060); larger only when a file would need more than MAX_PARTS. */
export const PART_SIZE = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
/** Lifetime of every pre-signed upload URL, in seconds. */
export const UPLOAD_URL_LIFETIME = 3600;
/** After this long, in milliseconds, no upload URL signed before works, clocks a little apart included. */
export const UPLOAD_URLS_EXPIRED_MS = (UPLOAD_URL_LIFETIME + 5 * 60) * 1000;
/** Part URLs signed per call. */
export const MAX_PARTS_PER_CALL = 100;

/** The extension, lower case with its dot, or "" (".gpkg" counts as an extension). */
export function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/**
 * A storage-safe file name: keeps [A-Za-z0-9._-], collapses everything else
 * to "_", never starts with a dot, at most 100 characters, extension kept.
 * The original name is stored as given and never used as a path.
 */
export function cleanFilename(filename: string): string {
  const clean = (s: string) =>
    s
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9._-]+/g, "_");
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const rawStem = dot >= 0 ? base.slice(0, dot) : base;
  const rawExt = dot >= 0 ? base.slice(dot + 1) : "";
  const extBody = clean(rawExt)
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 20);
  const ext = extBody ? `.${extBody}` : "";
  const stem = clean(rawStem).replace(/^\.+/, "") || "upload";
  return `${stem.slice(0, 100 - ext.length)}${ext}`;
}

/** Part size for a file: the default, or larger so the file needs at most 10,000 parts. */
export function partSizeFor(size: number, partSize: number): number {
  const min = Math.ceil(size / MAX_PARTS);
  if (min <= partSize) return partSize;
  const mib = 1024 * 1024;
  return Math.ceil(min / mib) * mib;
}

/** Text formats, which a GeoPackage holds in less room. */
const WORDY = new Set([".geojson", ".json", ".kml"]);

function tooLargeMessage({ filename, size }: NewUpload, maxBytes: number): string {
  const [is, most] = [sizeText(size), sizeText(maxBytes)];
  const found = is === most ? "a little more" : is;
  const smaller = WORDY.has(extensionOf(filename))
    ? "Split it, or save it as GeoPackage, which is often smaller."
    : "Split it into smaller files.";
  return `A file can be at most ${most}, and this one is ${found}. ${smaller}`;
}

/** Checks a new upload against the limits and decides how the browser sends it. */
export function planUpload(input: NewUpload, settings: UploadSettings): UploadPlan {
  if (input.size === 0)
    throw new ApiError(400, "empty_file", "The file is empty. Choose another, or save it again.");
  if (input.size > settings.maxBytes) {
    throw new ApiError(413, "file_too_large", tooLargeMessage(input, settings.maxBytes));
  }
  const ext = extensionOf(input.filename);
  if (!settings.extensions.includes(ext)) {
    throw new ApiError(
      415,
      "unsupported_format",
      `Files ending in ${ext || "(no extension)"} cannot be uploaded. ` +
        `Accepted: ${settings.extensions.join(", ")}.`,
    );
  }
  const contentType = input.contentType.trim() || "application/octet-stream";
  const multipart = input.size > settings.multipartThreshold;
  const partSize = multipart ? partSizeFor(input.size, settings.partSize) : undefined;
  return {
    filename: input.filename,
    size: input.size,
    contentType,
    storageName: cleanFilename(input.filename),
    method: multipart ? "multipart" : "single",
    partSize,
    partCount: partSize ? Math.ceil(input.size / partSize) : undefined,
  };
}
