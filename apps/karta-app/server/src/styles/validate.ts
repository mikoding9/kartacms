/**
 * Validation of a stored layer style (D-062): the shape kartaCMS stores, then
 * the MapLibre style spec on the style the layer would be assembled into.
 */

import {
  type LayerSpecification,
  type StyleSpecification,
  validateStyleMin,
} from "@maplibre/maplibre-gl-style-spec";
import { APP_NAME } from "../brand.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";
import { KARTA_PREFIX } from "./assemble.js";
import { LEGEND_KEY, legendProblems } from "./legend.js";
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
  /** Raster layers take raster style layers only (D-095). Default vector. */
  kind?: "vector" | "raster" | undefined;
  /**
   * An uploaded raster's tiles (D-103): `dem` takes `color-relief` and
   * `hillshade` layers on a raster-dem source (D-104); `image` (the default
   * for rasters) takes `raster` layers.
   */
  tileEncoding?: "image" | "dem" | null | undefined;
  /**
   * A vector remote layer's source layers (D-091): each style layer names one
   * of them as `source-layer`. Absent for kartaCMS's own layers, which may not.
   */
  sourceLayers?: readonly string[] | undefined;
  /** The sprite entries the assembled style would have. */
  sprites: SpriteEntry[];
  /** The glyph URL template the assembled style would have. */
  glyphs: string;
}

export type StyleValidation =
  { ok: true; spec: LayerStyleSpec } | { ok: false; problems: string[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The paint properties a raster style layer may set (D-095). */
export const RASTER_PAINT = new Set([
  "raster-opacity",
  "raster-brightness-min",
  "raster-brightness-max",
  "raster-contrast",
  "raster-saturation",
  "raster-hue-rotate",
  "raster-resampling",
]);

/** The paint properties of a data raster's style layers (D-104). */
export const DEM_PAINT: Readonly<Record<string, ReadonlySet<string>>> = {
  "color-relief": new Set(["color-relief-color", "color-relief-opacity", "resampling"]),
  hillshade: new Set([
    "hillshade-illumination-direction",
    "hillshade-illumination-altitude",
    "hillshade-illumination-anchor",
    "hillshade-exaggeration",
    "hillshade-shadow-color",
    "hillshade-highlight-color",
    "hillshade-accent-color",
    "hillshade-method",
    "resampling",
  ]),
};

/** Checks a style an admin sent; the problems read like `layers[2].paint.fill-color: ...`. */
export function validateLayerStyle(spec: unknown, ctx: ValidationContext): StyleValidation {
  const problems = shapeProblems(spec, ctx);
  if (problems.length > 0) return { ok: false, problems: problems.slice(0, MAX_PROBLEMS) };
  const style = spec as LayerStyleSpec;

  const sourceId = `${KARTA_PREFIX}${ctx.slug}`;
  const prefix = `${sourceId}:`;
  const raster = ctx.kind === "raster";
  const tiles = ["https://karta.invalid/{z}/{x}/{y}"];
  const wrapped: StyleSpecification = {
    version: 8,
    sources: {
      [sourceId]: !raster
        ? { type: "vector", tiles }
        : ctx.tileEncoding === "dem"
          ? {
              type: "raster-dem",
              tiles,
              tileSize: 256,
              encoding: "custom",
              redFactor: 65536,
              greenFactor: 256,
              blueFactor: 1,
              baseShift: 0,
            }
          : { type: "raster", tiles, tileSize: 256 },
    },
    ...(ctx.sprites.length > 0 ? { sprite: ctx.sprites } : {}),
    glyphs: ctx.glyphs,
    layers: style.layers.map(
      (l) =>
        (l.type === "background"
          ? { ...l, id: `${prefix}${l.id}` }
          : raster
            ? { ...l, id: `${prefix}${l.id}`, source: sourceId }
            : {
                ...l,
                id: `${prefix}${l.id}`,
                source: sourceId,
                "source-layer": ctx.sourceLayers ? l["source-layer"] : ctx.slug,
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
function shapeProblems(spec: unknown, ctx: ValidationContext): string[] {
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
    } else {
      const editor = spec.metadata["karta:editor"];
      if (
        editor !== undefined &&
        new TextEncoder().encode(JSON.stringify(editor)).length > MAX_EDITOR_BYTES
      ) {
        problems.push(`metadata.karta:editor: larger than ${MAX_EDITOR_BYTES / 1024} KB.`);
      }
      const legend = spec.metadata[LEGEND_KEY];
      if (legend !== undefined) problems.push(...legendProblems(legend));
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
    if ("source" in layer) {
      problems.push(`layers[${i}].source: not allowed; ${APP_NAME} adds the layer's own source.`);
    }
    if (ctx.kind === "raster" && ctx.tileEncoding === "dem") {
      problems.push(...demProblems(layer, i));
    } else if (ctx.kind === "raster") problems.push(...rasterProblems(layer, i));
    else if (ctx.sourceLayers && layer.type !== "background") {
      const sl = layer["source-layer"];
      if (typeof sl !== "string" || !ctx.sourceLayers.includes(sl)) {
        problems.push(
          `layers[${i}].source-layer: must be one of the source's layers (${ctx.sourceLayers.join(", ") || "none named"}).`,
        );
      }
    } else if ("source-layer" in layer) {
      problems.push(
        `layers[${i}].source-layer: not allowed; ${APP_NAME} adds the layer's own source.`,
      );
    }
  });
  return problems;
}

/** A raster layer's style layers: type raster, the raster paint properties, visibility. */
function rasterProblems(layer: Record<string, unknown>, i: number): string[] {
  const problems: string[] = [];
  if (layer.type !== "raster") {
    problems.push(`layers[${i}].type: a raster layer's style has only "raster" layers.`);
  }
  if ("source-layer" in layer) {
    problems.push(`layers[${i}].source-layer: not allowed on a raster layer.`);
  }
  if (layer.paint !== undefined && isObject(layer.paint)) {
    for (const key of Object.keys(layer.paint)) {
      if (!RASTER_PAINT.has(key)) problems.push(`layers[${i}].paint.${key}: not allowed here.`);
    }
  }
  if (layer.layout !== undefined && isObject(layer.layout)) {
    for (const key of Object.keys(layer.layout)) {
      if (key !== "visibility") problems.push(`layers[${i}].layout.${key}: not allowed here.`);
    }
  }
  return problems;
}

/** Whether a value holds the `["elevation"]` expression somewhere. */
function usesElevation(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (value.length === 1 && value[0] === "elevation") return true;
  return value.some(usesElevation);
}

/**
 * A data raster's style layers (D-104): `color-relief` and `hillshade` with
 * their paint properties, and visibility. A colour ramp reads `["elevation"]`,
 * the decoded value.
 */
function demProblems(layer: Record<string, unknown>, i: number): string[] {
  const problems: string[] = [];
  const allowed = typeof layer.type === "string" ? DEM_PAINT[layer.type] : undefined;
  if (!allowed) {
    problems.push(
      `layers[${i}].type: a data raster's style has only "color-relief" and "hillshade" layers.`,
    );
  }
  if ("source-layer" in layer) {
    problems.push(`layers[${i}].source-layer: not allowed on a raster layer.`);
  }
  if (allowed && layer.paint !== undefined && isObject(layer.paint)) {
    for (const key of Object.keys(layer.paint)) {
      if (!allowed.has(key)) problems.push(`layers[${i}].paint.${key}: not allowed here.`);
    }
    const color = layer.paint["color-relief-color"];
    if (Array.isArray(color) && color[0] === "step") {
      // MapLibre draws colour relief only from an interpolation over the value.
      problems.push(
        `layers[${i}].paint.color-relief-color: use "interpolate" over ["elevation"]; MapLibre draws nothing with "step".`,
      );
    } else if (Array.isArray(color) && !usesElevation(color)) {
      problems.push(
        `layers[${i}].paint.color-relief-color: a colour ramp must read ["elevation"], the raster's value.`,
      );
    }
  }
  if (layer.layout !== undefined && isObject(layer.layout)) {
    for (const key of Object.keys(layer.layout)) {
      if (key !== "visibility") problems.push(`layers[${i}].layout.${key}: not allowed here.`);
    }
  }
  return problems;
}

/** The message of a 422 invalid_style: one problem per line. */
export function invalidStyleMessage(problems: string[]): string {
  return `The style is not valid:\n${problems.map((p) => `- ${p}`).join("\n")}`;
}
