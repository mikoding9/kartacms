/**
 * Remote basemap styles (D-028), fetched through the outbound guard and kept
 * in memory.
 *
 * - A fresh entry (younger than ttlMs) is served as is.
 * - An expired or missing entry is refetched; concurrent requests for the
 *   same URL share one fetch.
 * - When the fetch fails, the last good style is served while it is younger
 *   than staleTtlMs; otherwise undefined. The failure is remembered for
 *   negativeTtlMs (30 s by default), so a dead basemap does not make every
 *   style request wait for the fetch timeout.
 *
 * Validation is strict: besides the shape checks (`version: 8`, a `sources`
 * object, a `layers` array), a style that `validateStyleMin` reports errors
 * for is rejected. MapLibre GL JS validates a style on load and refuses the
 * whole document when it has errors, so passing such a basemap on would blank
 * the preview; rejecting it leaves the layer drawn without a basemap
 * ("unavailable"). The first few errors are logged.
 *
 * The number of entries is bounded by the number of basemaps admins define,
 * so there is no eviction.
 */
import { type StyleSpecification, validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import type { SafeFetcher } from "../net/types.js";
import type { BasemapStyleCache } from "./types.js";

export interface BasemapStyleCacheOptions {
  ttlMs: number;
  staleTtlMs: number;
  /** How long a failure is remembered before the next fetch. Default 30 s. */
  negativeTtlMs?: number;
  now?: () => number;
  log?: (m: string) => void;
}

type Result = { style: StyleSpecification; styleUrl: string };

interface Entry {
  value?: Result;
  fetchedAt?: number;
  failedUntil?: number;
  inflight?: Promise<Result | undefined>;
}

const MAX_LOGGED_ERRORS = 3;

export function createBasemapStyleCache(
  fetcher: Pick<SafeFetcher, "fetchJson">,
  options: BasemapStyleCacheOptions,
): BasemapStyleCache {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const negativeTtlMs = options.negativeTtlMs ?? 30_000;
  const entries = new Map<string, Entry>();

  const stale = (e: Entry, t: number): Result | undefined =>
    e.value && e.fetchedAt !== undefined && t - e.fetchedAt < options.staleTtlMs
      ? e.value
      : undefined;

  async function load(url: string, e: Entry): Promise<Result | undefined> {
    try {
      const { url: finalUrl, json } = await fetcher.fetchJson(url);
      const problem = checkStyle(json);
      if (problem) throw new Error(problem);
      e.value = { style: json as StyleSpecification, styleUrl: finalUrl };
      e.fetchedAt = now();
      delete e.failedUntil;
      return e.value;
    } catch (err) {
      const t = now();
      e.failedUntil = t + negativeTtlMs;
      const fallback = stale(e, t);
      log(
        `basemap style ${url}: ${err instanceof Error ? err.message : String(err)}` +
          (fallback ? "; serving the last good copy" : ""),
      );
      return fallback;
    }
  }

  return {
    get(url) {
      try {
        let e = entries.get(url);
        if (!e) {
          e = {};
          entries.set(url, e);
        }
        const t = now();
        if (e.value && e.fetchedAt !== undefined && t - e.fetchedAt < options.ttlMs) {
          return Promise.resolve(e.value);
        }
        if (e.inflight) return e.inflight;
        if (e.failedUntil !== undefined && t < e.failedUntil) {
          return Promise.resolve(stale(e, t));
        }
        const entry = e;
        const p = load(url, entry).finally(() => {
          delete entry.inflight;
        });
        entry.inflight = p;
        return p;
      } catch (err) {
        log(`basemap style ${url}: ${err instanceof Error ? err.message : String(err)}`);
        return Promise.resolve(undefined);
      }
    },
  };
}

/** Why `json` is not a usable style, or undefined when it is. */
export function checkStyle(json: unknown): string | undefined {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return "not a JSON object";
  }
  const s = json as Record<string, unknown>;
  if (s.version !== 8) return "not a version 8 style";
  if (typeof s.sources !== "object" || s.sources === null || Array.isArray(s.sources)) {
    return "no sources object";
  }
  if (!Array.isArray(s.layers)) return "no layers array";
  let errors: { message: string }[];
  try {
    errors = validateStyleMin(json as StyleSpecification);
  } catch (err) {
    return `validation failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (errors.length > 0) {
    const shown = errors.slice(0, MAX_LOGGED_ERRORS).map((e) => e.message);
    const more =
      errors.length > MAX_LOGGED_ERRORS ? ` (+${errors.length - MAX_LOGGED_ERRORS} more)` : "";
    return `invalid style: ${shown.join("; ")}${more}`;
  }
  return undefined;
}
