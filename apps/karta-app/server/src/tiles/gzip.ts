import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { acceptsGzip } from "./pmtiles.js";

const gzipAsync = promisify(gzip);

/** Smaller bodies fit in one packet anyway. */
const MIN_BYTES = 1024;
/** Nearly the default's size for about half of its time on a large tile. */
const LEVEL = 4;

export const gzipBytes = (bytes: Uint8Array): Promise<Uint8Array> =>
  gzipAsync(bytes, { level: LEVEL });

/** The ETag of a tile sent gzipped: weak, as the bytes sent aren't the hashed ones. */
export const weakEtag = (etag: string): string => (etag.startsWith("W/") ? etag : `W/${etag}`);

/**
 * A live or a remote server's vector tile as the client gets it (D-218): gzipped when it accepts that and
 * the tile is worth it. The ETag then is weak; If-None-Match compares
 * weakly, so it still ends in 304.
 */
export async function gzipTile(
  bytes: Uint8Array,
  etag: string,
  acceptEncoding: string | undefined,
): Promise<{ bytes: Uint8Array; headers: Record<string, string> }> {
  if (bytes.byteLength < MIN_BYTES || !acceptsGzip(acceptEncoding)) return { bytes, headers: {} };
  return {
    bytes: await gzipBytes(bytes),
    headers: {
      "Content-Encoding": "gzip",
      ETag: weakEtag(etag),
    },
  };
}
