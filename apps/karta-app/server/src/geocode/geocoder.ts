/**
 * Place search (D-135): the operator's geocoder, called by karta-app through
 * the outbound guard (rule 13), never by the browser. The template is
 * `KARTA_GEOCODER_URL`, with `{query}` and optionally `{lang}`; the answer is
 * GeoJSON, as Nominatim (`format=geojson`), Photon and Pelias give it, and
 * is normalised to a label, a point and a box.
 */
import { OutboundError, type SafeFetcher } from "../net/types.js";

export interface Place {
  label: string;
  /** [longitude, latitude]. */
  point: [number, number];
  /** [west, south, east, north]; null when the geocoder gives none. */
  bbox: [number, number, number, number] | null;
}

export interface Geocoder {
  /** Up to MAX_PLACES places; throws GeocoderError when the geocoder fails. */
  search(q: string, lang: string): Promise<Place[]>;
}

export class GeocoderError extends Error {}

export const MAX_PLACES = 10;
const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_ENTRIES = 1000;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const text = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** The template filled in: the query and language are URL-encoded. */
export function geocoderRequestUrl(template: string, q: string, lang: string): string {
  return template
    .replaceAll("{query}", encodeURIComponent(q))
    .replaceAll("{lang}", encodeURIComponent(lang));
}

/** The primary language of an Accept-Language header, as two or three letters; "en" otherwise. */
export function preferredLanguage(header: string | undefined): string {
  const first = header?.split(",")[0]?.split(";")[0]?.trim().toLowerCase() ?? "";
  const primary = first.split("-")[0] ?? "";
  return /^[a-z]{2,3}$/.test(primary) ? primary : "en";
}

function box(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(isNumber)) return null;
  const [a, b, c, d] = value as [number, number, number, number];
  return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

/** Photon has no single label: its name and address parts, without repeats. */
function photonLabel(p: Json): string | undefined {
  const street = text(p.street);
  const parts = [
    text(p.name),
    street ? [street, text(p.housenumber)].filter(Boolean).join(" ") : undefined,
    text(p.city) ?? text(p.town) ?? text(p.village),
    text(p.state),
    text(p.country),
  ].filter((part): part is string => part !== undefined);
  const unique = parts.filter((part, i) => parts.indexOf(part) === i);
  return unique.length > 0 ? unique.join(", ") : undefined;
}

/** One GeoJSON feature as a place; null when it has no point or no label. */
function place(feature: unknown): Place | null {
  if (!isObject(feature)) return null;
  const geometry = feature.geometry;
  const props = isObject(feature.properties) ? feature.properties : {};
  if (!isObject(geometry) || geometry.type !== "Point" || !Array.isArray(geometry.coordinates)) {
    return null;
  }
  const [lon, lat] = geometry.coordinates as unknown[];
  if (!isNumber(lon) || !isNumber(lat) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  // Nominatim: display_name; Pelias: label; Photon: built from its parts.
  const label = text(props.display_name) ?? text(props.label) ?? photonLabel(props);
  if (!label) return null;
  // GeoJSON's bbox (Nominatim, Pelias), or Photon's extent [w, n, e, s].
  return { label: label.slice(0, 300), point: [lon, lat], bbox: box(feature.bbox ?? props.extent) };
}

/** The places of a GeoJSON FeatureCollection; anything else is a failure. */
export function placesFromGeoJson(json: unknown): Place[] {
  if (!isObject(json) || !Array.isArray(json.features)) {
    throw new GeocoderError("The geocoder did not answer a GeoJSON FeatureCollection.");
  }
  return json.features
    .map(place)
    .filter((p): p is Place => p !== null)
    .slice(0, MAX_PLACES);
}

export function createGeocoder(options: {
  template: string;
  fetcher: Pick<SafeFetcher, "fetchJson">;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}): Geocoder {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { places: Place[]; expires: number }>();

  return {
    async search(q, lang) {
      const key = `${lang}\u0000${q.toLowerCase()}`;
      const hit = cache.get(key);
      if (hit && hit.expires > now()) return hit.places;
      let json: unknown;
      try {
        ({ json } = await options.fetcher.fetchJson(geocoderRequestUrl(options.template, q, lang), {
          accept: "application/geo+json, application/json",
        }));
      } catch (error) {
        if (error instanceof OutboundError) {
          throw new GeocoderError(`The geocoder could not be reached (${error.code}).`);
        }
        throw error;
      }
      const places = placesFromGeoJson(json);
      cache.delete(key);
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, { places, expires: now() + ttlMs });
      return places;
    },
  };
}
