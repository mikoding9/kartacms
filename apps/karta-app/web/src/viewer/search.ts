import type { Attachment } from "../attachments/types.ts";

/**
 * The viewer's search (D-134, D-135): a map's features through
 * `/pub/maps/{slug}/search`, with the map token when there is one, and places
 * through `/pub/geocode`. Never sends cookies.
 */

/** [west, south, east, north] in WGS84. */
export type Bbox = [number, number, number, number];

export interface FeatureHit {
  layerId: string;
  layerSlug: string;
  layerTitle: string;
  featureId: string | number | null;
  attribute: string;
  value: string;
  bbox: Bbox | null;
}

export interface PlaceHit {
  label: string;
  /** [longitude, latitude]. */
  point: [number, number];
  bbox: Bbox | null;
}

export type SearchHit = ({ kind: "feature" } & FeatureHit) | ({ kind: "place" } & PlaceHit);

/** The text is too short to send. */
export const MIN_QUERY = 2;

const headersFor = (token: string | undefined): Record<string, string> => ({
  accept: "application/json",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

async function getJson<T>(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetchImpl(url, {
    credentials: "omit",
    headers: headersFor(token),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

export async function searchFeatures(
  mapSlug: string,
  q: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<FeatureHit[]> {
  const url = `/pub/maps/${encodeURIComponent(mapSlug)}/search?q=${encodeURIComponent(q)}`;
  return (await getJson<{ results: FeatureHit[] }>(url, token, fetchImpl)).results;
}

export async function searchPlaces(
  q: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceHit[]> {
  const url = `/pub/geocode?q=${encodeURIComponent(q)}`;
  return (await getJson<{ places: PlaceHit[] }>(url, undefined, fetchImpl)).places;
}

/**
 * A found feature's properties, from OGC API Features through the map, so
 * the popup shows what a click on it would; null when it cannot be read.
 */
export async function featureProperties(
  hit: FeatureHit,
  mapSlug: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown> | null> {
  if (hit.featureId === null) return null;
  const url = `/ogc/collections/${encodeURIComponent(hit.layerSlug)}/items/${encodeURIComponent(
    String(hit.featureId),
  )}?map=${encodeURIComponent(mapSlug)}`;
  try {
    const feature = await getJson<{ properties?: Record<string, unknown> | null }>(
      url,
      token,
      fetchImpl,
    );
    return feature.properties ?? null;
  } catch {
    return null;
  }
}

/** A feature's photos and files (D-186), for its popup. */
export async function featureAttachments(
  url: string,
  token: string | undefined,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<Attachment[]> {
  return (await getJson<{ attachments: Attachment[] }>(url, token, fetchImpl, signal)).attachments;
}

/** Where to show a hit: its box, or a point's tiny box. */
export function hitTarget(hit: SearchHit): { bbox: Bbox; point: [number, number] } | null {
  if (hit.kind === "place") {
    const [lng, lat] = hit.point;
    return { bbox: hit.bbox ?? [lng, lat, lng, lat], point: hit.point };
  }
  if (!hit.bbox) return null;
  const [w, s, e, n] = hit.bbox;
  return { bbox: hit.bbox, point: [(w + e) / 2, (s + n) / 2] };
}
