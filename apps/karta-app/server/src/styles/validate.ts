/**
 * Validation of a stored layer style (D-062): the shape kartaCMS stores, then
 * the MapLibre style spec on the style the layer would be assembled into.
 */
import {
  type LayerSpecification,
  type StyleSpecification,
  validateStyleMin,
} from "@maplibre/maplibre-gl-style-spec";
import type { LayerStyleSpec } from "../registry/starting-styles.js";
import { KARTA_PREFIX } from "./assemble.js";
import type { SpriteEntry } from "./types.js";

/** At most this many problems are listed in one message. */
export const MAX_PROBLEMS = 10;
/** `metadata["karta:editor"]` as JSON, at most (D-062). */
export const MAX_EDITOR_BYTES = 64 * 1024;
/** Style layers in one layer style, at most. */
export const MAX_STYLE_LAYERS = 200;

export interface ValidationContext {
  /** The layer's slug: the source is `karta:<slug>`, the source-layer `<slug>`. */
  slug: string;
  /** The sprite entries the assembled style would have. */
  sprites: SpriteEntry[];
  /** The glyph URL template the assembled style would have. */
  glyphs: string;
}

export type StyleValidation =
  { ok: true; spec: LayerStyleSpec } | { ok: false; problems: string[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks a style an admin sent; the problems read like `layers[2].paint.fill-color: ...`. */
export function validateLayerStyle(spec: unknown, ctx: ValidationContext): StyleValidation {
  const problems = shapeProblems(spec);
  if (problems.length > 0) return { ok: false, problems: problems.slice(0, MAX_PROBLEMS) };
  const style = spec as LayerStyleSpec;

  const sourceId = `${KARTA_PREFIX}${ctx.slug}`;
  const prefix = `${sourceId}:`;
  const wrapped: StyleSpecification = {
    version: 8,
    sources: {
      [sourceId]: { type: "vector", tiles: ["https://karta.invalid/{z}/{x}/{y}"] },
    },
    ...(ctx.sprites.length > 0 ? { sprite: ctx.sprites } : {}),
    glyphs: ctx.glyphs,
    layers: style.layers.map(
      (l) =>
        (l.type === "background"
          ? { ...l, id: `${prefix}${l.id}` }
          : {
              ...l,
              id: `${prefix}${l.id}`,
              source: sourceId,
              "source-layer": ctx.slug,
            }) as unknown as LayerSpecification,
    ),
  };
  const errors = validateStyleMin(wrapped);
  if (errors.length === 0) return { ok: true, spec: style };
  return {
    ok: false,
    problems: errors.slice(0, MAX_PROBLEMS).map((e) =>
      e.message
        .split(prefix)
        .join("")
        // The style was never parsed from text, so there is no line to point at.
        .replace(/, previously used at line undefined$/, ""),
    ),
  };
}

/** What MapLibre would not catch, or what kartaCMS adds itself. */
function shapeProblems(spec: unknown): string[] {
  if (!isObject(spec)) return ['The style must be an object: { "layers": [...] }.'];
  const problems: string[] = [];
  for (const key of Object.keys(spec)) {
    if (key !== "layers" && key !== "metadata") {
      problems.push(`${key}: not allowed; a layer style has only "layers" and "metadata".`);
    }
  }
  if (spec.metadata !== undefined) {
    if (!isObject(spec.metadata)) {
      problems.push("metadata: must be an object.");
    } else if (spec.metadata["karta:editor"] !== undefined) {
      const bytes = new TextEncoder().encode(JSON.stringify(spec.metadata["karta:editor"])).length;
      if (bytes > MAX_EDITOR_BYTES) {
        problems.push(`metadata.karta:editor: larger than ${MAX_EDITOR_BYTES / 1024} KB.`);
      }
    }
  }
  const layers = spec.layers;
  if (!Array.isArray(layers)) {
    problems.push("layers: must be an array.");
    return problems;
  }
  if (layers.length === 0) problems.push("layers: a style needs at least one layer.");
  if (layers.length > MAX_STYLE_LAYERS) {
    problems.push(`layers: at most ${MAX_STYLE_LAYERS} layers.`);
  }
  layers.forEach((layer, i) => {
    if (!isObject(layer)) {
      problems.push(`layers[${i}]: must be an object.`);
      return;
    }
    if (typeof layer.id !== "string" || layer.id.length === 0) {
      problems.push(`layers[${i}].id: a non-empty string is required.`);
    }
    if (typeof layer.type !== "string" || layer.type.length === 0) {
      problems.push(`layers[${i}].type: a non-empty string is required.`);
    }
    for (const key of ["source", "source-layer"]) {
      if (key in layer) {
        problems.push(`layers[${i}].${key}: not allowed; kartaCMS adds the layer's own source.`);
      }
    }
  });
  return problems;
}

/** The message of a 422 invalid_style: one problem per line. */
export function invalidStyleMessage(problems: string[]): string {
  return `The style is not valid:\n${problems.map((p) => `- ${p}`).join("\n")}`;
}
