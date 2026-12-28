/**
 * What the viewer reads from its address (D-073): the map's slug from the
 * path, the key from the fragment (`#key=…`) and embed mode from `?embed=1`.
 * The fragment never reaches the server, server logs or `Referer`; the key is
 * only ever sent in the Authorization header of the token exchange.
 */

import { type Choices, readChoices } from "@karta/job-types/map-data";

/** A kartaCMS key (D-072). Anything else in `#key=` is not a key. */
export const KEY_PATTERN = /^karta_[a-z2-7]{10}_[A-Za-z0-9_-]{43}$/;

export interface ViewerLocation {
  /** null for `/m/` alone or a path the viewer does not serve. */
  slug: string | null;
  /** The key from the fragment: a string when one is given (valid or not), else null. */
  key: string | null;
  embed: boolean;
}

/** `/m/<slug>` with an optional trailing slash; the slug is decoded. */
export function slugFromPath(pathname: string): string | null {
  const match = /^\/m\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** The draft's id in `/preview/<id>` (D-207), or null. */
export const previewFromPath = (pathname: string): string | null =>
  /^\/preview\/([0-9a-f-]{36})\/?$/i.exec(pathname)?.[1] ?? null;

/** The `key` parameter of a fragment such as `#key=karta_…`; null when there is none. */
export function keyFromHash(hash: string): string | null {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const key = params.get("key");
  return key === null || key === "" ? null : key;
}

/** The filters a visitor chose, from `#filter=…` (D-213); none when they can't be read. */
export function choicesFromHash(hash: string): Choices {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  return readChoices(params.get("filter")) ?? {};
}

/** The fragment with these filters, and all else that is in it. */
export function hashWithChoices(hash: string, choices: Choices): string {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  if (Object.keys(choices).length > 0) params.set("filter", JSON.stringify(choices));
  else params.delete("filter");
  return params.size > 0 ? `#${params}` : "";
}

/** The fragment with this key where it has none of its own. */
export function hashWithKey(hash: string, key: string | null): string {
  if (key === null || keyFromHash(hash) !== null) return hash;
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  params.set("key", key);
  return `#${params}`;
}

export function embedFromSearch(search: string): boolean {
  const value = new URLSearchParams(search).get("embed");
  return value === "1" || value === "true";
}

export function parseViewerLocation(location: {
  pathname: string;
  search: string;
  hash: string;
}): ViewerLocation {
  return {
    slug: slugFromPath(location.pathname),
    key: keyFromHash(location.hash),
    embed: embedFromSearch(location.search),
  };
}

export const isKey = (value: string) => KEY_PATTERN.test(value);
