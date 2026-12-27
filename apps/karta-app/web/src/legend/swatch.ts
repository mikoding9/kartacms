/** The size of a swatch and its lines, the same on the page and on the PNG. */
import type { Stroke } from "./types.ts";

export const SWATCH_WIDTH = 24;
export const SWATCH_HEIGHT = 16;
/** Enough for a point: rows of points alone take less room. */
export const POINT_WIDTH = 16;

/** A map's 1 to 40 px line, drawn to fit. `scale` keeps a casing wider than its line. */
export const strokeScale = (strokes: readonly Stroke[]) =>
  Math.min(1, 9 / Math.max(1, ...strokes.map((stroke) => stroke.width)));

export const outlineWidth = (outline: Stroke) => Math.min(3, Math.max(0.75, outline.width));

export const circleRadius = (radius: number, outline: Stroke | undefined) =>
  Math.min(7.5 - (outline ? outlineWidth(outline) : 0), Math.max(2, radius));

/**
 * Dashes are in line widths; capped so that a swatch shows more than one. Round
 * ends reach half a width into the gap from both sides, so a gap stays wider.
 */
export const dashes = (stroke: Stroke, width: number): number[] | undefined =>
  stroke.dash?.map((part, index) => {
    const length = part * width;
    const open = stroke.round && index % 2 === 1 && part > 1;
    return Math.min(length, open ? width + 3 : 8);
  });
