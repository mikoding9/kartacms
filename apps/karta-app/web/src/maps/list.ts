/**
 * The list of maps, asked for in pages (D-226): `GET /api/maps` with `limit`,
 * and the search, the filters and the sort done by the server.
 */
import type { MapSummary } from "../api/types.ts";

export const MAPS = "/api/maps";

export interface MapList {
  maps: MapSummary[];
  /** The maps that match, before paging. */
  total: number;
}

export interface MapsQuery {
  q?: string | undefined;
  owner?: "me" | "others" | undefined;
  visibility?: "public" | "private" | undefined;
  listed?: boolean | undefined;
  editable?: boolean | undefined;
  /** `title`, `updated`, `created`, `layers` or `owner`, `-` in front for descending. */
  sort?: string | undefined;
  /** Always: no caller takes the whole list. */
  limit: number;
  offset?: number | undefined;
}

/** The address of one page of the list. */
export function mapsKey(query: MapsQuery): string {
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined || value === "" || (name === "offset" && value === 0)) continue;
    out.set(name, String(value));
  }
  return `${MAPS}?${out}`;
}

/** Every page of the list that is cached, for `mutate` after a map changed. */
export const isMapsList = (key: unknown): boolean =>
  typeof key === "string" && (key === MAPS || key.startsWith(`${MAPS}?`));
