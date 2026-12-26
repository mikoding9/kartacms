/**
 * The basemap check (D-070): before a basemap is saved, and from the form's
 * Check button. Every request goes through the outbound guard (rule 13).
 *
 * - vector_style: the URL must give a MapLibre style that passes the same
 *   check the basemap style cache makes.
 * - raster_tiles: the URL must be a template with {z}, {x} and {y} (or {-y}),
 *   and tile 0/0/0 must answer 2xx with an image.
 */
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { OutboundError, type SafeFetcher } from "../net/types.js";
import { checkStyle } from "../styles/style-check.js";

export type BasemapType = "vector_style" | "raster_tiles";

export type BasemapCheckResult =
  | { ok: true; name?: string; attribution?: string }
  | { ok: false; error: "basemap_unreachable" | "invalid_basemap"; message: string };

export interface BasemapFetchers {
  /** For style documents (Accept: application/json). */
  style: Pick<SafeFetcher, "fetchJson">;
  /** For raster tiles (Accept: image/*). */
  tile: Pick<SafeFetcher, "fetch">;
}

/** Placeholders a raster tile URL must carry; {-y} stands for {y}. */
export function hasTilePlaceholders(url: string): boolean {
  return (
    url.includes("{z}") && url.includes("{x}") && (url.includes("{y}") || url.includes("{-y}"))
  );
}

/** The URL of tile 0/0/0 (at zoom 0 the TMS row is 0 as well). */
export function firstTileUrl(template: string): string {
  return template.replaceAll(/\{(z|x|y|-y)\}/g, "0");
}

/** Why the request failed, in the two codes the API answers with. */
function outboundFailure(e: unknown, what: string): BasemapCheckResult {
  if (e instanceof OutboundError) {
    switch (e.code) {
      case "bad_body":
        return { ok: false, error: "invalid_basemap", message: `The ${what} is not JSON.` };
      case "too_large":
        return { ok: false, error: "invalid_basemap", message: `The ${what} is too large.` };
      case "bad_url":
        return { ok: false, error: "invalid_basemap", message: e.message };
      default:
        return {
          ok: false,
          error: "basemap_unreachable",
          message: `The ${what} could not be fetched: ${e.message}`,
        };
    }
  }
  return {
    ok: false,
    error: "basemap_unreachable",
    message: `The ${what} could not be fetched.`,
  };
}

/** Attribution strings written inline on the style's sources, joined. */
function styleAttribution(style: StyleSpecification): string | undefined {
  const found = new Set<string>();
  for (const source of Object.values(style.sources ?? {})) {
    const a = (source as { attribution?: unknown }).attribution;
    if (typeof a === "string" && a.trim()) found.add(a.trim());
  }
  return found.size > 0 ? [...found].join(" ") : undefined;
}

export async function checkBasemap(
  fetchers: BasemapFetchers,
  type: BasemapType,
  url: string,
): Promise<BasemapCheckResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "invalid_basemap", message: "The URL is not valid." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "invalid_basemap", message: "The URL must be http or https." };
  }

  if (type === "vector_style") {
    let json: unknown;
    try {
      json = (await fetchers.style.fetchJson(url)).json;
    } catch (e) {
      return outboundFailure(e, "style");
    }
    const problem = await checkStyle(json);
    if (problem) {
      return {
        ok: false,
        error: "invalid_basemap",
        message: `The URL does not give a MapLibre style: ${problem}.`,
      };
    }
    const style = json as StyleSpecification;
    const attribution = styleAttribution(style);
    return {
      ok: true,
      ...(typeof style.name === "string" && style.name.trim() ? { name: style.name.trim() } : {}),
      ...(attribution ? { attribution } : {}),
    };
  }

  if (!hasTilePlaceholders(url)) {
    return {
      ok: false,
      error: "invalid_basemap",
      message: "A raster tile URL must contain {z}, {x} and {y} (or {-y}).",
    };
  }
  let contentType: string;
  try {
    const res = await fetchers.tile.fetch(firstTileUrl(url));
    contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
  } catch (e) {
    return outboundFailure(e, "tile 0/0/0");
  }
  if (!contentType.startsWith("image/")) {
    return {
      ok: false,
      error: "invalid_basemap",
      message: `Tile 0/0/0 is not an image (${contentType || "no content type"}).`,
    };
  }
  return { ok: true };
}
