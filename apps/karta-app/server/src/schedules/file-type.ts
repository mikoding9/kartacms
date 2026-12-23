/**
 * What kind of file an address gave (D-176): its extension, which decides how
 * it is loaded, as for a file that a person uploads. The worker then checks the
 * real format.
 */
import { ApiError } from "../errors.js";
import { extensionOf, UPLOAD_EXTENSIONS } from "../uploads/service.js";

const BY_TYPE: Record<string, string> = {
  "application/geo+json": ".geojson",
  "application/vnd.geo+json": ".geojson",
  "application/json": ".json",
  "application/geopackage+sqlite3": ".gpkg",
  "application/x-gpkg": ".gpkg",
  "application/flatgeobuf": ".fgb",
  "application/zip": ".zip",
  "application/x-zip-compressed": ".zip",
  "text/csv": ".csv",
  "application/csv": ".csv",
  "application/vnd.google-earth.kml+xml": ".kml",
  "application/vnd.google-earth.kmz": ".kmz",
  "image/tiff": ".tif",
  "image/jp2": ".jp2",
};

const accepted = (extension: string): string | undefined =>
  (UPLOAD_EXTENSIONS as readonly string[]).includes(extension) ? extension : undefined;

/** The extension of the last part of an address's path, if an upload takes it. */
function ofAddress(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const last = new URL(url).pathname.split("/").pop() ?? "";
  try {
    return accepted(extensionOf(decodeURIComponent(last)));
  } catch {
    return accepted(extensionOf(last));
  }
}

/** The extension of the file name in a Content-Disposition header (RFC 6266). */
function ofDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  // Only the end of the name matters, so its encoding (RFC 8187) doesn't.
  const names = header.matchAll(/filename\*?\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/gi);
  for (const [, quoted, bare] of names) {
    const extension = accepted(extensionOf(quoted ?? bare ?? ""));
    if (extension) return extension;
  }
  return undefined;
}

/**
 * From the address as set, the name the server gives the file, the address
 * that answered, then the Content-Type. A web page is refused whatever its
 * name: a sign-in or error page often comes instead of the file.
 */
export function fileExtension(asked: string, answer: { url: string; headers: Headers }): string {
  const type = (answer.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "text/html" || type === "application/xhtml+xml") {
    throw new ApiError(415, "unsupported_format", "The address gave a web page, not a file.");
  }
  const extension =
    ofAddress(asked) ??
    ofDisposition(answer.headers.get("content-disposition")) ??
    ofAddress(answer.url) ??
    BY_TYPE[type];
  if (extension) return extension;
  throw new ApiError(
    415,
    "unsupported_format",
    `The address gave a file of a kind that can't be loaded. Accepted: ${UPLOAD_EXTENSIONS.join(", ")}.`,
  );
}
