/**
 * The public catalogue's API (D-122): `/pub/catalogue` and
 * `/pub/catalogue/layers/:slug`, read without a session. The explore pages
 * import nothing of the admin panel, so this is their own small client.
 */

export type CatalogueType = "map" | "layer";
export type CatalogueSort = "updated" | "title";

export interface CatalogueItem {
  type: CatalogueType;
  slug: string;
  title: string;
  description: string | null;
  keywords: string[];
  updatedAt: string;
  thumbnailUrl: string | null;
  url: string;
  layer?: {
    kind: "vector" | "raster";
    geometryType: string | null;
    sourceType: "postgis_table" | "upload" | "remote";
  };
}

/** The owner's look (D-199); addresses are relative to the app's URL. */
export interface CatalogueLook {
  name: string | null;
  logoUrl: string | null;
  logoDarkUrl: string | null;
  hero: "painting" | "picture" | "plain";
  heroUrl: string | null;
  /** Percent of black over the picture. */
  heroShade: number;
  accent: string | null;
  headerLinks: CatalogueLink[];
  footerLinks: CatalogueLink[];
  /** Whether "Sign in" is shown. */
  signIn: boolean;
}

/** The server takes only `https`, `http` and `mailto` addresses (D-200). */
export interface CatalogueLink {
  label: string;
  url: string;
}

export interface CataloguePage {
  title: string;
  intro: string | null;
  look: CatalogueLook;
  /** Markdown; null with a search or filter, as `featured` is empty then (D-200). */
  about: string | null;
  featured: CatalogueItem[];
  total: number;
  items: CatalogueItem[];
  keywords: Array<{ keyword: string; count: number }>;
  /** Every listed map and layer, before any filter (D-150). */
  counts: { maps: number; layers: number };
}

export type LayerLinkRel = "style" | "tilejson" | "ogc-collection" | "ogc-tiles" | "ogc-items";

export interface LayerLink {
  rel: LayerLinkRel;
  href: string;
  title: string;
}

export interface CatalogueLayer {
  slug: string;
  title: string;
  description: string | null;
  keywords: string[];
  contact: string | null;
  attribution: string | null;
  licence: string | null;
  kind: "vector" | "raster";
  geometryType: string | null;
  sourceType: "postgis_table" | "upload" | "remote";
  extent: [number, number, number, number] | null;
  minZoom: number;
  maxZoom: number;
  updatedAt: string;
  thumbnailUrl: string | null;
  /** In display order (D-158). */
  attributes: Array<{
    name: string;
    type: string;
    label: string | null;
    description: string | null;
  }>;
}

export interface CatalogueLayerPage {
  layer: CatalogueLayer;
  links: LayerLink[];
  maps: Array<{ slug: string; title: string; url: string }>;
}

/** A failed request: `code` is the server's error code, "network" or "unknown". */
export class CatalogueError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Catalogue request failed: ${status} ${code}`);
    this.name = "CatalogueError";
  }
}

/** True when the catalogue is switched off (the server answers 404 catalogue_off). */
export const isCatalogueOff = (error: unknown) =>
  error instanceof CatalogueError && error.code === "catalogue_off";

/** GET a JSON document from /pub; errors become CatalogueError. */
export async function getJson<T>(url: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: "application/json" } });
  } catch {
    throw new CatalogueError(0, "network");
  }
  if (!response.ok) {
    let code = "unknown";
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string") code = body.error;
    } catch {
      // Not JSON: keep "unknown".
    }
    throw new CatalogueError(response.status, code);
  }
  return (await response.json()) as T;
}

/** The page size of the card grid (the API allows 1–48). */
export const PAGE_SIZE = 24;

/** The longest search the API accepts. */
export const MAX_QUERY_LENGTH = 200;

/** The filters of /explore, as kept in its URL. */
export interface Filters {
  q: string;
  type: CatalogueType | null;
  keyword: string | null;
  sort: CatalogueSort;
}

/** Reads the filters from the page's query string; unknown values fall back to the defaults. */
export function readFilters(params: URLSearchParams): Filters {
  const type = params.get("type");
  const sort = params.get("sort");
  return {
    q: (params.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH),
    type: type === "map" || type === "layer" ? type : null,
    keyword: params.get("keyword")?.trim() || null,
    sort: sort === "title" ? "title" : "updated",
  };
}

/** The page's query string for `filters`: defaults are left out. */
export function filtersToSearch(filters: Filters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  if (filters.type) params.set("type", filters.type);
  if (filters.keyword) params.set("keyword", filters.keyword);
  if (filters.sort !== "updated") params.set("sort", filters.sort);
  return params;
}

/** The API URL for one page of results. */
export function catalogueUrl(filters: Filters, offset: number, limit = PAGE_SIZE): string {
  const params = filtersToSearch(filters);
  params.set("limit", String(limit));
  if (offset > 0) params.set("offset", String(offset));
  return `/pub/catalogue?${params}`;
}

export const layerUrl = (slug: string) => `/pub/catalogue/layers/${encodeURIComponent(slug)}`;

export const hasFilters = (filters: Filters) =>
  filters.q !== "" || filters.type !== null || filters.keyword !== null;
