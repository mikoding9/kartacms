import { createHash } from "node:crypto";

/** Strong ETag from the tile bytes, never the revision (D-042). */
export function tileEtag(bytes: Uint8Array): string {
  return `"${createHash("sha256").update(bytes).digest("base64url")}"`;
}

/**
 * The entity tags of an If-None-Match header, `W/` stripped (RFC 9110 §13.1.2
 * uses the weak comparison). `*` stays `*`. No header: an empty list.
 */
export function ifNoneMatchTags(header: string | undefined): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .filter((t) => t !== "");
}

/** Whether If-None-Match tags match a tile's ETag; `*` matches any tile. */
export function matchesIfNoneMatch(tags: readonly string[], etag: string): boolean {
  return tags.some((t) => t === "*" || t === etag);
}
