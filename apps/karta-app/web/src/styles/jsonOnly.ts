/**
 * Why the visual editor can't read a style from its layers (D-229), in plain
 * sentences: what the editor writes but does not read back, a property it does
 * not have, or a filter it could not have written. Nothing is said where none
 * of these is the reason.
 */
import type { MapFilterLayer } from "@karta/job-types/map-filter";
import type { StyleLayer, StyleSpec } from "../api/types.ts";
import { labelFields, placeProblem, placesFor, readSortKey } from "./labels.ts";
import { isFormsOwn } from "./lines.ts";
import { DEFAULT_HEAT, DEFAULT_RAISED, readsBack } from "./marks.ts";
import {
  type Drawing,
  defaultDrawing,
  defaultLabel,
  type GeometryFamily,
  modelOf,
  modelToLayers,
  splitPlace,
} from "./model.ts";

/** The paint and layout properties the form writes, by the kind of layer, worked out from what it writes. */
let written: Map<string, Set<string>> | null = null;
function writtenProperties(): Map<string, Set<string>> {
  if (written) return written;
  written = new Map();
  for (const family of ["point", "line", "polygon", "geometry"] as const) {
    const label = defaultLabel("a", ["A"]);
    const plain = { ...defaultDrawing(family), label };
    const icon: Drawing = { ...plain, icon: { set: "a", name: "a", size: 1 } };
    const sized: Drawing = {
      ...plain,
      size: { attribute: "a", min: 0, max: 1, radius: [1, 2], width: [1, 2] },
    };
    const labels = placesFor(family).map(
      (place): Drawing => ({
        ...plain,
        label: {
          ...label,
          ...{ place, capitals: true, letterSpacing: 1, overlap: true, sortAttribute: "a" },
        },
      }),
    );
    // Each property of a line's look (D-232).
    const look = { dash: [1, 1], cap: "square", join: "bevel", blur: 1, offset: 1 } as const;
    const lined: Drawing = {
      ...plain,
      line: { ...look, dash: [...look.dash] },
      outline: { ...look, dash: [...look.dash] },
      order: { attribute: "a", top: "large" },
    };
    const raised: Drawing = { ...plain, mark: "raised", raised: { ...DEFAULT_RAISED, base: 1 } };
    const weight = { weightAttribute: "a", min: 0, max: 1 };
    const heat: Drawing = { ...plain, mark: "heat", heat: { ...DEFAULT_HEAT, ...weight } };
    for (const drawing of [plain, icon, sized, lined, ...labels, raised, heat]) {
      for (const layer of modelToLayers(modelOf(drawing), family)) {
        const known = written.get(layer.type) ?? new Set<string>();
        for (const key of propertiesOf(layer).keys()) known.add(key);
        written.set(layer.type, known);
      }
    }
  }
  return written;
}

/** A colour as the form writes it. */
const HEX = /^#[0-9a-f]{6}$/i;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const propertiesOf = (layer: StyleLayer): Map<string, unknown> =>
  new Map(
    [layer.layout, layer.paint].flatMap((group) => (isObject(group) ? Object.entries(group) : [])),
  );

const isOddDash = (value: unknown): boolean =>
  Array.isArray(value) && value.length % 2 === 1 && value.every((item) => typeof item === "number");

/** Whether an expression uses one of these operators anywhere. */
const uses = (node: unknown, ...ops: string[]): boolean =>
  Array.isArray(node) &&
  ((typeof node[0] === "string" && ops.includes(node[0])) ||
    node.some((item) => uses(item, ...ops)));

function list(items: Iterable<string>): string {
  const all = [...items];
  const last = all.pop() ?? "";
  return all.length > 0 ? `${all.join(", ")} and ${last}` : last;
}

export function jsonOnlyReasons(
  spec: StyleSpec,
  family: GeometryFamily,
  filterLayer?: MapFilterLayer | null,
): string[] {
  const kept = new Set<string>();
  const unknown = new Set<string>();
  const expressions = new Set<string>();
  let filter = false;
  let label = false;
  let color: string | null = null;
  let place: string[] | null = null;
  let transform: string | null = null;
  let pairs = false;
  for (const layer of spec.layers) {
    const known = writtenProperties().get(layer.type);
    const ownMark = layer.type === "heatmap" || layer.type === "fill-extrusion";
    if (layer.type === "heatmap" && !propertiesOf(layer).has("heatmap-color"))
      kept.add("a heat map in MapLibre's own colours");
    for (const [key, value] of propertiesOf(layer)) {
      if (!known?.has(key)) unknown.add(key);
      else if (ownMark && readsBack(layer, key)) continue;
      else if (ownMark && key !== "fill-extrusion-color") expressions.add(key);
      else if (key === "icon-image" && typeof value === "string") kept.add("an icon");
      else if (key === "text-field") label ||= labelFields(value) === null;
      else if (key === "text-transform" && typeof value === "string") {
        if (value !== "uppercase" && value !== "none") transform ??= value;
      }
      // Read back, or written beside a size from a field, which is said already.
      else if (isFormsOwn(key, value) || key === "symbol-sort-key") continue;
      else if (key === "circle-sort-key" && uses(propertiesOf(layer).get("circle-radius"), "get"))
        continue;
      else if (key === "text-font" || key === "text-offset") continue;
      // It follows a circle or a line that is said already.
      else if (key === "text-radial-offset" || key === "text-line-height") continue;
      else if (key === "line-dasharray" && isOddDash(value)) pairs = true;
      else if (Array.isArray(value) || isObject(value)) {
        const byField = uses(value, "get");
        const isColor = key.endsWith("-color");
        const size = /-(radius|width|size|blur|offset)$/.test(key);
        if (isColor && byField && uses(value, "match")) kept.add("colours by category");
        else if (isColor && byField && uses(value, "step")) kept.add("colours by class");
        else if (isColor && byField && uses(value, "interpolate")) kept.add("smooth colours");
        else if (size && byField) kept.add("sizes from a field");
        else if (size && uses(value, "zoom")) kept.add("sizes that grow with the zoom");
        else expressions.add(key);
      } else if (key.endsWith("-color") && typeof value === "string" && !HEX.test(value)) {
        color ??= value;
      }
    }
    if (layer.type === "symbol" && isObject(layer.layout) && "text-field" in layer.layout) {
      const { layout } = layer;
      if (!Array.isArray(layout["text-radial-offset"] ?? layout["text-line-height"]))
        place ??= placeProblem(layout, family, 1);
      const order = layout["symbol-sort-key"];
      if (Array.isArray(order) && !readSortKey(order, layout["text-allow-overlap"] === true))
        expressions.add("symbol-sort-key");
    }
    if (layer.filter !== undefined) {
      const { id, type } = layer;
      filter ||= splitPlace({ id, type, filter: layer.filter }, family, filterLayer) === null;
    }
  }
  const quoted = (keys: Iterable<string>) => list([...keys].map((key) => `“${key}”`));
  return [
    ...(kept.size > 0
      ? [`This style has ${list(kept)}, which the visual editor can't read back from JSON.`]
      : []),
    ...(unknown.size > 0 ? [`The visual editor has no setting for ${quoted(unknown)}.`] : []),
    ...(expressions.size > 0
      ? [
          `The visual editor could not have written the ${expressions.size === 1 ? "expression" : "expressions"} in ${quoted(expressions)}.`,
        ]
      : []),
    ...(pairs ? ["The dash lengths are not in pairs of a dash and a gap."] : []),
    ...(color !== null
      ? [`The visual editor reads colours written as #rrggbb only, not “${color}”.`]
      : []),
    ...(label ? ["A label here is more than the values of one or two fields."] : []),
    ...(transform !== null
      ? [
          `The visual editor writes labels as they are or in capitals, not with “text-transform” “${transform}”.`,
        ]
      : []),
    ...(place
      ? [
          `A label here stands where the visual editor could not have put it${place.length > 0 ? `, by its ${quoted(place)}` : ""}.`,
        ]
      : []),
    ...(filter ? ["A filter here is one that the visual editor could not have written."] : []),
  ];
}
