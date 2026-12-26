/**
 * The viewer's feature search (D-134): the text attributes an admin marked
 * searchable, read through a map under the caller's access. Each layer is one
 * item query (D-087) with one more filter, `any` of `contains` (the row-rule
 * operator, case-insensitive), so the caller's row rule is compiled in as for
 * any other read. The map's display filter (D-175) is one more.
 */
import { attributeKind, type RowRule } from "@karta/job-types/row-rule";
import type { CachedLayer, CachedMap, CatalogSnapshot } from "../catalog/cache.js";
import type { LayerAttribute } from "../db/schema.js";
import { isFeatureCollection } from "../ogc/features.js";
import { createSemaphore } from "../semaphore.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import type { ParsedCrs } from "./crs.js";
import type { DataService } from "./service.js";

/** Searchable attributes per layer, at most (D-134). */
export const MAX_SEARCH_ATTRIBUTES = 10;
/** Results per layer. */
export const SEARCH_RESULTS_PER_LAYER = 5;
/** Layers of one map searched, at most, in map order. */
export const MAX_SEARCH_LAYERS = 10;
/** Layers of one search read at once (D-223). */
const SEARCHED_AT_ONCE = 2;
/** Length of `q`, trimmed. */
export const SEARCH_QUERY = { min: 2, max: 100 } as const;

/** CRS84: the item query's boxes are WGS84 whatever this says; it is required. */
const CRS84: ParsedCrs = { srid: 4326, latLon: false };

type SearchLayer = { attributes: readonly LayerAttribute[]; geometryColumn: string | null };

/** The attributes that may be searchable: the layer's text attributes (D-134). */
export function searchCandidates(layer: SearchLayer): string[] {
  return layer.attributes
    .filter((a) => a.name !== layer.geometryColumn && attributeKind(a.type) === "text")
    .map((a) => a.name);
}

/**
 * The layer's searchable attributes that are still text attributes: a column
 * dropped by a refresh (D-132) is skipped, not an error.
 */
export function searchableAttributes(
  layer: SearchLayer & { searchAttributes: readonly string[] },
): string[] {
  const candidates = new Set(searchCandidates(layer));
  return layer.searchAttributes.filter((name) => candidates.has(name));
}

/** Whether the viewer can search the layer: a feature collection with searchable attributes. */
export function isSearchable(layer: CachedLayer): boolean {
  return isFeatureCollection(layer) && searchableAttributes(layer).length > 0;
}

/** Why a list of searchable attributes is refused; undefined when it is fine. */
export function searchAttributesProblem(
  layer: SearchLayer,
  names: readonly string[],
): string | undefined {
  if (names.length > MAX_SEARCH_ATTRIBUTES) {
    return `At most ${MAX_SEARCH_ATTRIBUTES} attributes can be searchable.`;
  }
  if (new Set(names).size !== names.length) return "An attribute is listed twice.";
  const candidates = searchCandidates(layer);
  const wrong = names.filter((n) => !candidates.includes(n));
  if (wrong.length === 0) return undefined;
  return (
    `${wrong.map((n) => `“${n}”`).join(", ")} cannot be searched: only registered text attributes can.` +
    (candidates.length > 0 ? ` Attributes that can: ${candidates.join(", ")}.` : "")
  );
}

/** The search as a row rule: any searchable attribute contains `q`. */
export function searchRule(attributes: readonly [string, ...string[]], q: string): RowRule {
  const [first, ...rest] = attributes.map((attr) => ({ attr, op: "contains" as const, value: q }));
  return { any: [first as NonNullable<typeof first>, ...rest] };
}

export interface SearchHit {
  layerId: string;
  layerSlug: string;
  layerTitle: string;
  /** The feature id; null for a layer without one. */
  featureId: string | number | null;
  /** The first searchable attribute that matched, and its value. */
  attribute: string;
  value: string;
  /** [west, south, east, north] in WGS84; null for a row without geometry. */
  bbox: [number, number, number, number] | null;
}

/** Trimmed `q`, or undefined when it is too short or too long. */
export function searchQuery(raw: string | undefined): string | undefined {
  const q = (raw ?? "").trim().replace(/\s+/g, " ");
  return q.length >= SEARCH_QUERY.min && q.length <= SEARCH_QUERY.max ? q : undefined;
}

/**
 * Searches the map's searchable layers the caller can read through it, in map
 * order, at most MAX_SEARCH_LAYERS of them, SEARCH_RESULTS_PER_LAYER each.
 */
export async function searchMap(
  data: Pick<DataService, "items">,
  who: TileCaller,
  map: CachedMap,
  snapshot: CatalogSnapshot,
  q: string,
): Promise<SearchHit[]> {
  const layers: {
    layer: CachedLayer;
    rowFilter: RowRule | null;
    shown: RowRule | undefined;
    attributes: string[];
  }[] = [];
  for (const ml of map.layers) {
    const layer = snapshot.layersById.get(ml.layerId);
    // A filter that no longer works shows nothing of the layer, so nothing is found.
    if (!layer || !isSearchable(layer) || ml.filter === "invalid") continue;
    const access = layerAccess(who, layer, map, snapshot);
    if (!access.read) continue;
    layers.push({
      layer,
      rowFilter: access.rowFilter,
      shown: ml.filter?.rule,
      attributes: searchableAttributes(layer),
    });
    if (layers.length === MAX_SEARCH_LAYERS) break;
  }
  const needle = q.toLowerCase();
  const inTurn = createSemaphore(SEARCHED_AT_ONCE);
  const pages = await Promise.all(
    layers.map(async ({ layer, rowFilter, shown, attributes }) => {
      const page = await inTurn(() =>
        data.items({
          layer,
          rowFilter,
          filters: [searchRule(attributes as [string, ...string[]], q), ...(shown ? [shown] : [])],
          limit: SEARCH_RESULTS_PER_LAYER,
          crs: CRS84,
        }),
      );
      return page.rows.map((row): SearchHit => {
        const texts = attributes.map((name) => [name, row.properties[name]] as const);
        const [attribute, value] = texts.find(
          ([, v]) => typeof v === "string" && v.toLowerCase().includes(needle),
        ) ??
          texts.find(([, v]) => typeof v === "string") ?? [attributes[0] ?? "", ""];
        return {
          layerId: layer.id,
          layerSlug: layer.slug,
          layerTitle: layer.title,
          featureId: row.id,
          attribute,
          value: typeof value === "string" ? value : "",
          bbox: row.bbox,
        };
      });
    }),
  );
  return pages.flat();
}
