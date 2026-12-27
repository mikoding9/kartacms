/** The legend's shapes (D-160, D-161). No runtime code: the viewer includes this folder. */

/** A style's own legend settings, in `metadata["karta:legend"]`. */
export interface LegendSettings {
  hidden?: true;
  /** Replaces the heading (the classified attribute's label). */
  title?: string;
  /** Row label by row key; keys whose row is gone are ignored. */
  labels?: Record<string, string>;
}

export interface Stroke {
  color: string;
  /** Pixels on the map; the swatch limits it. */
  width: number;
  opacity: number;
  dash?: number[];
  /** Dashes with round ends: a dash of 0 is a dot. */
  round?: true;
}

/** One picture in a row. A colour is any CSS colour. */
export type LegendSymbol =
  | { kind: "fill"; color: string | null; opacity: number; outline?: Stroke }
  /** Bottom to top: a casing, then the line. */
  | { kind: "line"; strokes: Stroke[] }
  | { kind: "circle"; color: string | null; opacity: number; radius: number; outline?: Stroke }
  /**
   * An image of the style's sprites; `color` recolours it when it can be (D-149).
   * Null: a colour the legend cannot read, so only a picture is shown as it is.
   */
  | { kind: "icon"; image: string; color: string | null; opacity: number }
  /** Drawn by a rule the legend does not read. */
  | { kind: "unknown" };

export interface LegendRow {
  /**
   * `value:<value>`, `other`, `class:<start>` (`class:` for the first), `nodata`,
   * `layer:<style layer id>`, `size:<value>` for a graded size, or `single`.
   */
  key: string;
  /** Null when the layer's title says it all: one swatch beside it. */
  label: string | null;
  /** The label without the style's own: what the style editor shows as placeholder. */
  defaultLabel: string | null;
  /** More than one for a mixed-geometry layer. */
  symbols: LegendSymbol[];
  /**
   * The values it stands for, null being no value; for `other`, those it does not:
   * they have a colour of their own, or are not drawn. Absent for other rows.
   */
  values?: readonly (string | number | null)[];
}

export interface LegendGradient {
  /** Position 0 to 1, in order. */
  stops: { at: number; color: string }[];
  /** The text at the start and the end. */
  from: string;
  to: string;
  opacity: number;
  /**
   * The value at each stop, first and last too, where the colours are spaced evenly
   * because their values are too uneven to be told apart on a bar (D-233).
   */
  marks?: { at: number; text: string }[];
}

export type LegendBlock =
  | { kind: "rows"; heading: string | null; rows: LegendRow[] }
  | { kind: "gradient"; heading: string | null; gradient: LegendGradient };

/** A layer's legend, or null when it has none. */
export interface Legend {
  blocks: LegendBlock[];
  /** Rows left out of a very long legend, after the last one. */
  more?: number;
}
