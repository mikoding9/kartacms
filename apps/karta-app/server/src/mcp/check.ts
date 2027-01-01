/**
 * What `check_map` finds (D-245): what can be told from the map, its layers' fields and
 * styles, without drawing it. Colours on the basemap are not judged: nobody knows here
 * what lies under them.
 */
import { blockFields } from "@karta/job-types/map-data";
import type { MapDesign, PageBlock } from "@karta/job-types/map-design";
import { Color } from "@maplibre/maplibre-gl-style-spec";
import { type ColumnAttribute, styleColumns, unknownFieldWarnings } from "../registry/columns.js";

export interface Finding {
  /** `problem`: a visitor would see something wrong; `hint`: worth a look. */
  level: "problem" | "hint";
  layerId?: string;
  message: string;
}

export interface CheckedLayer {
  id: string;
  title: string;
  /** Null: nobody knows them, as for a remote layer. */
  attributes: readonly ColumnAttribute[] | null;
  attribution: string | null;
  extent: readonly number[] | null;
  /** The style that the map draws it with. */
  spec: unknown;
  visible: boolean;
  opacity: number;
}

export interface CheckedMap {
  view: { center: readonly number[]; zoom: number } | null;
  design: MapDesign | null;
  layers: readonly CheckedLayer[];
}

/** Below these, WCAG calls text hard to read: 4.5 for text, 3 for large text and signs. */
const TEXT_CONTRAST = 4.5;
const LABEL_CONTRAST = 3;
const SMALL_TEXT = 10;
const FAINT = 0.2;

/** WCAG's contrast of two plain colours, 1 to 21; undefined when one isn't plain. */
export function contrast(a: unknown, b: unknown): number | undefined {
  const luminance = (value: unknown) => {
    const color = typeof value === "string" ? Color.parse(value) : undefined;
    if (!color || color.a < 0.5) return undefined;
    const [r = 0, g = 0, b = 0] = color.rgb.map((v) =>
      v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [x, y] = [luminance(a), luminance(b)];
  if (x === undefined || y === undefined) return undefined;
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

interface Drawing {
  id?: string;
  type?: string;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
}

const drawingsOf = (spec: unknown): Drawing[] => {
  const layers = (spec as { layers?: unknown } | null)?.layers;
  return Array.isArray(layers) ? layers : [];
};

function labelFindings(layer: CheckedLayer): Finding[] {
  return drawingsOf(layer.spec).flatMap(({ id, type, paint = {}, layout = {} }) => {
    if (type !== "symbol" || !layout["text-field"]) return [];
    const say = (level: Finding["level"], what: string): Finding => ({
      level,
      layerId: layer.id,
      message: `The labels of “${layer.title}” (drawing ${JSON.stringify(id)}) ${what}`,
    });
    const found: Finding[] = [];
    const halo = paint["text-halo-width"];
    if (halo === undefined || halo === 0) {
      found.push(
        say("hint", "have no halo, so they are hard to read where the map under them is busy."),
      );
    } else {
      const ratio = contrast(paint["text-color"] ?? "#000000", paint["text-halo-color"]);
      if (ratio !== undefined && ratio < LABEL_CONTRAST) {
        found.push(
          say("problem", "have nearly the colour of their halo. Make one of them darker."),
        );
      }
    }
    if (!layout["text-font"]) {
      found.push(
        say(
          "hint",
          'name no font. Set `text-font`, as ["Noto Sans Regular"], or each browser takes one of its own.',
        ),
      );
    }
    const size = layout["text-size"];
    if (typeof size === "number" && size < SMALL_TEXT) {
      found.push(say("problem", `are ${size} pixels high. Use ${SMALL_TEXT + 1} or more.`));
    }
    return found;
  });
}

const blocksOf = (design: MapDesign): PageBlock[] => (design.panels ?? []).flatMap((p) => p.blocks);

function designFindings(design: MapDesign): Finding[] {
  const found: Finding[] = [];
  // Without panels, the page is the usual one, with a legend.
  const legend =
    !design.panels ||
    blocksOf(design).some(
      (b) => b.type === "legend" || (b.type === "layers" && b.legend !== false),
    );
  if (!legend) {
    found.push({
      level: "problem",
      message: "The page has no legend. Add a block of the type `layers` or `legend`.",
    });
  }
  const looks = [design, ...(design.panels ?? []).flatMap((p) => [p, ...p.blocks])];
  for (const { look } of looks) {
    const ratio = contrast(look?.text, look?.background);
    if (ratio !== undefined && ratio < TEXT_CONTRAST) {
      found.push({
        level: "problem",
        message: `The text ${look?.text} is hard to read on ${look?.background}. Choose colours further apart.`,
      });
    }
  }
  return found;
}

/** Whether the opening view is far from every layer whose place is known. */
function looksElsewhere({ view, layers }: CheckedMap): boolean {
  const extents = layers.flatMap(({ extent }) => (extent?.length === 4 ? [extent] : []));
  if (!view || extents.length < layers.length || extents.length === 0) return false;
  const [lon = 0, lat = 0] = view.center;
  // More than a wide screen shows, so that only a clear mistake is named.
  const reach = 1440 / 2 ** view.zoom;
  return extents.every(
    ([west = 0, south = 0, east = 0, north = 0]) =>
      lon < west - reach || lon > east + reach || lat < south - reach || lat > north + reach,
  );
}

export function checkMap(map: CheckedMap): Finding[] {
  if (map.layers.length === 0) {
    return [{ level: "problem", message: "The map has no layers. Add some with save_map." }];
  }
  const found: Finding[] = [];
  for (const layer of map.layers) {
    const { id: layerId, title } = layer;
    if (layer.attributes) {
      const read = new Set([...styleColumns(layer.spec), ...blockFields(map.design, layerId)]);
      for (const message of unknownFieldWarnings(read, layer.attributes, `“${title}”`)) {
        found.push({ level: "problem", layerId, message });
      }
    }
    if (layer.visible && layer.opacity < FAINT) {
      found.push({
        level: "problem",
        layerId,
        message: `“${title}” is hardly to be seen: its opacity is ${layer.opacity}.`,
      });
    }
    if (!layer.attribution) {
      found.push({
        level: "hint",
        layerId,
        message: `“${title}” names no source, so the map gives no credit for it. Ask the person where the data comes from; they can write it down as the layer's attribution in the panel.`,
      });
    }
    found.push(...labelFindings(layer));
  }
  if (!map.layers.some((l) => l.visible)) {
    found.push({ level: "problem", message: "Every layer is hidden when the map opens." });
  }
  if (looksElsewhere(map)) {
    found.push({
      level: "problem",
      message:
        "The map opens far from its layers. Set `view` to one near them, or to null to fit them.",
    });
  }
  if (map.design) found.push(...designFindings(map.design));
  return found;
}
