/**
 * Which rows a block of a map's page adds up for this caller (D-211): the layer
 * as its tiles are read through the map, with the caller's row rule, the map's
 * own filter (D-175) and the choices made in the map's filters (D-213).
 */
import {
  type BlockData,
  choiceRules,
  dataBlockProblem,
  dataBlocks,
  readChoices,
} from "@karta/job-types/map-data";
import type { CachedMap, CatalogSnapshot } from "../catalog/cache.js";
import { ApiError } from "../errors.js";
import { constantProblem } from "../filters/rule.js";
import { isFeatureCollection } from "../ogc/features.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import type { TotalsService } from "./totals.js";

const CRS84 = { srid: 4326, latLon: false };

export interface BlockDataRequest {
  who: TileCaller;
  /** The map as drawn, or its draft; `saved` then says who may read what. */
  map: CachedMap;
  saved?: CachedMap | undefined;
  snapshot: CatalogSnapshot;
  block: string;
  /** West, south, east, north in degrees; what is in view. */
  bbox: string | undefined;
  /** As JSON, see `Choices`. */
  filters: string | undefined;
}

const notFound = () =>
  new ApiError(404, "block_not_found", "The map has no such number, chart or filter to show.");

function parseBox(text: string): [number, number, number, number] {
  const box = text.split(",").map((part) => (part.trim() === "" ? Number.NaN : Number(part)));
  const [w = Number.NaN, s = 0, e = 0, n = 0] = box;
  if (
    box.length !== 4 ||
    !box.every(Number.isFinite) ||
    s > n ||
    Math.abs(w) > 180 ||
    Math.abs(e) > 180
  ) {
    throw new ApiError(400, "invalid_query", "bbox must be west,south,east,north in degrees.");
  }
  return [w, s, e, n];
}

export async function blockData(
  totals: Pick<TotalsService, "of">,
  { who, map, saved = map, snapshot, block: id, bbox, filters }: BlockDataRequest,
): Promise<BlockData> {
  const block = dataBlocks(map.design).find((b) => b.id === id);
  const placed = map.layers.find((l) => l.layerId === block?.layer);
  const layer = block && snapshot.layersById.get(block.layer);
  const access = layer && layerAccess(who, layer, saved, snapshot);
  // The same for each reason, so that a closed layer tells nothing (D-170).
  if (!block || !placed || !layer || !access?.read) throw notFound();
  const unusable = (why: string) => new ApiError(422, "block_not_usable", why);
  if (!isFeatureCollection(layer)) {
    throw unusable("This layer has no rows that Karta can add up.");
  }
  const shown = placed.filter;
  if (shown === "invalid") {
    throw unusable("The map's own filter of this layer no longer works.");
  }
  const problem = dataBlockProblem(block, layer.attributes);
  if (problem) throw unusable(problem);

  const choices = readChoices(filters);
  if (!choices) throw new ApiError(400, "invalid_query", "filters is not valid.");
  // The ends of a range don't move with what is chosen in it, or elsewhere.
  const ends = block.type === "filter" && (block.form === "range" || block.form === "dates");
  const { rules, unfit } = choiceRules(map.design, ends ? {} : choices, layer, block.id);
  if (unfit.length > 0 || rules.some((rule) => constantProblem(rule, layer.attributes))) {
    throw new ApiError(400, "invalid_filter", "A filter doesn't fit the map; clear the filters.");
  }
  const inView = block.type !== "filter" && block.rows !== "all";
  const box = inView && bbox !== undefined ? parseBox(bbox) : undefined;
  const data = await totals.of(block, {
    layer,
    rowFilter: access.rowFilter,
    filters: [...(shown ? [shown.rule] : []), ...rules],
    bbox: box && { box, crs: CRS84 },
  });
  return layer.mode === "published" ? { ...data, published: true } : data;
}
