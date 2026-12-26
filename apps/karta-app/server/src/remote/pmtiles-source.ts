/**
 * Remote PMTiles behind the proxy (D-092): the same reader as published
 * builds, over a range source that reads through the proxy fetcher with the
 * layer's header and query rules applied. The browser never sends a range
 * upstream.
 */
import { createHash } from "node:crypto";
import type { SafeFetcher } from "../net/types.js";
import type { ArchiveRef, RangeSource } from "../tiles/pmtiles.js";
import type { UpstreamRequest } from "./upstream.js";

/**
 * A range source that reads `request.url` with `request.headers`, ignoring
 * the archive key (which holds no secret, so it is safe to name in caches).
 */
export function remotePmtilesSource(
  fetcher: Pick<SafeFetcher, "fetch">,
  request: UpstreamRequest,
  options: { sameOriginOnly?: boolean } = {},
): RangeSource {
  return {
    async read(_key, offset, length) {
      const res = await fetcher.fetch(request.url, {
        headers: request.headers,
        range: { offset, length },
        // With a secret, no redirect to another server (D-093).
        sameOriginOnly: options.sameOriginOnly ?? false,
      });
      return res.body;
    },
  };
}

/**
 * How long a remote archive's header and directories are trusted: the file
 * can be replaced upstream without kartaCMS knowing, so they are read again
 * at least this often.
 */
export const REMOTE_ARCHIVE_TTL_MS = 10 * 60_000;

/**
 * The largest directory read from a remote file, decompressed. Tools that make
 * PMTiles keep theirs far below; one of this size takes 32 MB once decoded (D-223).
 */
export const REMOTE_DIRECTORY_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A remote archive's identity in the reader's cache: the layer, its URL (as a
 * hash: a stored URL holds no secret, but the key need not hold the URL
 * either), the layer's `updatedAt`, and a time bucket of REMOTE_ARCHIVE_TTL_MS.
 */
export function remoteArchive(
  layerId: string,
  url: string,
  updatedAt: Date,
  now: number = Date.now(),
): ArchiveRef {
  const hash = createHash("sha256")
    .update(`${url}\n${updatedAt.getTime()}`)
    .digest("base64url")
    .slice(0, 22);
  return {
    key: url,
    etagKey: `remote:${layerId}:${hash}:${Math.floor(now / REMOTE_ARCHIVE_TTL_MS)}`,
    maxDirectoryBytes: REMOTE_DIRECTORY_MAX_BYTES,
  };
}
