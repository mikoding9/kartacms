/**
 * Adds the tile token to MapLibre's requests for kartaCMS's own tiles and styles.
 *
 * The header goes only to same-origin URLs under /ogc/ or /pub/, never to a
 * basemap's third-party hosts, so the token cannot leak off-site. The style's
 * tile URLs are absolute on KARTA_PUBLIC_APP_URL; for the admin preview to see
 * private layers, that URL must be the origin the SPA is served from (in dev
 * the Vite origin, which proxies /ogc and /pub). If it differs, requests to it
 * carry no token and private layers do not render.
 */
import type { RequestParameters, RequestTransformFunction } from "maplibre-gl";

const KARTA_PREFIXES = ["/ogc/", "/pub/"];

/** True when `url` (absolute or relative) is a same-origin /ogc/ or /pub/ URL. */
export function isKartaUrl(url: string, origin: string = window.location.origin): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url, origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  return KARTA_PREFIXES.some((prefix) => parsed.pathname.startsWith(prefix));
}

/**
 * MapLibre's transformRequest is called synchronously per request, so it reads
 * the current token through `getToken`; useTileToken keeps that token fresh.
 */
export function createTransformRequest(
  getToken: () => string | undefined,
): RequestTransformFunction {
  return (url): RequestParameters | undefined => {
    if (!isKartaUrl(url)) return undefined;
    const token = getToken();
    if (!token) return undefined;
    return { url, headers: { Authorization: `Bearer ${token}` } };
  };
}
