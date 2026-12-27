/** What a new heat map starts with, from what is known of the layer (D-234). */
import type { Layer } from "../api/types.ts";
import { DEFAULT_HEAT, type HeatSettings } from "./marks.ts";

type Extent = Layer["extent"];

/** The zoom at which all of a layer is about in view; null when it has no size. */
export function fitZoom(extent: Extent): number | null {
  const size = extent ? Math.max(extent[2] - extent[0], extent[3] - extent[1]) : 0;
  return size > 0 ? Math.max(0, Math.log2(360 / size)) : null;
}

/** As many points as one strength of 1 can show apart, with all of the layer in view. */
const FEW = 200;
/**
 * A 256th of the strength at the least: MapLibre draws no point whose heat is under
 * about a 4000th, so with less a heat map would vanish on a map zoomed out.
 */
const MOST_LEVELS = 4;

/** The growth with another end, over no more zooms than it can. */
export const growTo = (from: number, to: number) => ({
  from: Math.max(0, to - MOST_LEVELS, Math.min(from, to - 1)),
  to,
});

/**
 * Points crowd together four times as much with each zoom out, so one strength is
 * right at one zoom only. Growing by as much with each zoom in, up to the zoom
 * where the points are as far apart as a few would be, the ramp reads the same.
 */
export function startGrow({ extent, dataSize }: Pick<Layer, "extent" | "dataSize">) {
  const fit = fitZoom(extent);
  if (fit === null) return growTo(0, 9);
  const crowd = Math.max(1, (dataSize?.features ?? 0) / FEW);
  const to = Math.min(22, Math.max(1, Math.round((fit + Math.log2(crowd) / 2) * 2) / 2));
  return growTo(0, to);
}

/**
 * What many points start with. A strength of 1 is right for points spread evenly;
 * most data is crowded in places, which are then one dark patch. With less than
 * half, evenly spread points are hardly seen.
 */
const MANY_STRENGTH = 0.5;

/** A few points, or an unknown number, keep the one strength. */
export function startHeat(layer: Pick<Layer, "extent" | "dataSize">): HeatSettings {
  const many = (layer.dataSize?.features ?? 0) > FEW && fitZoom(layer.extent) !== null;
  return many
    ? { ...DEFAULT_HEAT, strength: MANY_STRENGTH, grow: startGrow(layer) }
    : { ...DEFAULT_HEAT };
}
