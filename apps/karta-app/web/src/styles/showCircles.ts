/**
 * "Heat map until zoom N, then circles" (D-234): two drawings of one style, the
 * heat map until that zoom and the points themselves from it on.
 */
import { fitZoom } from "./heatStart.ts";
import { DEFAULT_HEAT, heatColors } from "./marks.ts";
import {
  addDrawing,
  changeDrawing,
  type Drawing,
  type EditorModel,
  type GeometryFamily,
} from "./model.ts";

type Extent = [number, number, number, number] | null;

const RED = "#e31a1c";

/** Where the points take over when the heat map has no "Until zoom" yet. */
const USUAL_ZOOM = 9;

/**
 * For a layer of one town, which opens closer than the usual zoom, two zooms
 * closer than all of it is in view: from 9 on the heat map would never be seen.
 */
function usualZoom(extent: Extent): number {
  return Math.min(16, Math.max(USUAL_ZOOM, Math.round(fitZoom(extent) ?? 0) + 2));
}

/** The zoom from which the points themselves would be drawn; null where none is left. */
export function circlesZoom(
  heat: Pick<Drawing, "minZoom" | "maxZoom">,
  extent: Extent = null,
): number | null {
  const from = heat.minZoom ?? 0;
  const zoom = heat.maxZoom ?? Math.max(usualZoom(extent), Math.floor(from) + 1);
  return zoom > from && zoom < 24 ? zoom : null;
}

const isZoom = (zoom: number | null | undefined): zoom is number => typeof zoom === "number";

/**
 * The drawing that takes over from a heat map: the same features drawn as they are,
 * from a zoom on. Of several, the one that starts nearest to the heat map's end.
 */
export function circlesOf(
  model: EditorModel,
  heat: Drawing,
): (Drawing & { minZoom: number }) | null {
  const filter = JSON.stringify(heat.filter);
  const end = heat.maxZoom;
  const found = model.drawings.filter(
    (drawing): drawing is Drawing & { minZoom: number } =>
      drawing.mark === "shape" &&
      isZoom(drawing.minZoom) &&
      drawing.minZoom > (heat.minZoom ?? 0) &&
      // One that ends before the heat map does is no sequel of it.
      (drawing.maxZoom ?? 25) > (end ?? drawing.minZoom) &&
      JSON.stringify(drawing.filter) === filter,
  );
  const far = ({ minZoom }: { minZoom: number }) =>
    isZoom(end) ? Math.abs(minZoom - end) : minZoom;
  return found.sort((a, b) => far(a) - far(b))[0] ?? null;
}

/**
 * The model with the heat map ending at `circlesZoom` and a new drawing of the
 * same features from there on, on top, and that one's id; unchanged, with a
 * null id, when there is no room for it.
 */
export function showCircles(
  model: EditorModel,
  id: string,
  family: GeometryFamily,
  extent: Extent = null,
): { model: EditorModel; id: string | null } {
  const heat = model.drawings.find((drawing) => drawing.id === id);
  const zoom = heat ? circlesZoom(heat, extent) : null;
  if (heat?.mark !== "heat" || zoom === null) return { model, id: null };
  const added = addDrawing(model, family);
  if (added.id === null) return added;
  const ended = changeDrawing(added.model, id, {
    maxZoom: zoom,
    // The legend names both now, so a name that nobody gave says what it draws.
    ...(/^Drawing \d+$/.test(heat.name) && { name: "Heat map" }),
  });
  const next = changeDrawing(ended, added.id, {
    name: family === "point" ? "Circles" : "Shapes",
    minZoom: zoom,
    filter: structuredClone(heat.filter),
    legend: heat.legend,
    // A strong colour of the heat map's own, so that the two look like one.
    color: heatColors(heat.heat ?? DEFAULT_HEAT)[3] ?? RED,
  });
  return { model: next, id: added.id };
}
