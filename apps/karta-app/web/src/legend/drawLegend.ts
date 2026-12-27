/** The legend on the downloaded picture (D-136, D-160): a light panel, bottom left. */
import { inlineSymbols } from "./derive.ts";
import { type GetImage, iconCanvas } from "./icon.ts";
import { middleMarks } from "./marks.ts";
import {
  circleRadius,
  dashes,
  outlineWidth,
  SWATCH_HEIGHT,
  SWATCH_WIDTH,
  strokeScale,
} from "./swatch.ts";
import type { Legend, LegendGradient, LegendSymbol, Stroke } from "./types.ts";

export interface LegendItem {
  title: string;
  legend: Legend;
}

/** One line of the panel. */
type Line =
  | { kind: "title" | "heading"; text: string }
  | { kind: "row"; symbols: LegendSymbol[]; text: string }
  | { kind: "gradient"; gradient: LegendGradient }
  /** Rows the legend itself leaves out. */
  | { kind: "more"; count: number };

const HEIGHT = { title: 20, heading: 16, row: 19, gradient: 32, more: 16 };
const PAD = 8;
const MAX_WIDTH = 260;
const TEXT = "#111827";
const MUTED = "#4b5563";
const NEUTRAL = "#6b7280";

function linesOf(items: readonly LegendItem[]): Line[] {
  return items.flatMap(({ title, legend }): Line[] => {
    const symbols = inlineSymbols(legend);
    if (symbols) return [{ kind: "row", symbols, text: title }];
    return [
      { kind: "title", text: title },
      ...legend.blocks.flatMap((block): Line[] => [
        ...(block.heading === null ? [] : [{ kind: "heading" as const, text: block.heading }]),
        ...(block.kind === "gradient"
          ? [{ kind: "gradient" as const, gradient: block.gradient }]
          : block.rows.map((row) => ({
              kind: "row" as const,
              symbols: row.symbols,
              text: row.label ?? "",
            }))),
      ]),
      ...(legend.more ? [{ kind: "more" as const, count: legend.more }] : []),
    ];
  });
}

const isEntry = (line: Line) => line.kind !== "title" && line.kind !== "heading";

const moreText = (count: number) => `and ${count} more`;

/** The lines that fit in `height`, and how many rows are left out. */
export function fitLines(lines: Line[], height: number): { shown: Line[]; more: number } {
  const total = (list: Line[]) => list.reduce((sum, line) => sum + HEIGHT[line.kind], 0);
  if (total(lines) <= height) return { shown: lines, more: 0 };
  const shown: Line[] = [];
  let used = HEIGHT.heading; // "and N more"
  for (const line of lines) {
    used += HEIGHT[line.kind];
    if (used > height) break;
    shown.push(line);
  }
  // A heading needs a row under it.
  while (shown.length > 0 && !isEntry(shown.at(-1) as Line)) shown.pop();
  const rows = (list: Line[]) =>
    list.reduce(
      (sum, line) => sum + (line.kind === "more" ? line.count : isEntry(line) ? 1 : 0),
      0,
    );
  return { shown, more: rows(lines) - rows(shown) };
}

/** `text`, cut with "…" to fit `width`. */
function cut(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  if (ctx.measureText(text).width <= width) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (ctx.measureText(`${text.slice(0, middle)}…`).width <= width) low = middle;
    else high = middle - 1;
  }
  return `${text.slice(0, low).trimEnd()}…`;
}

/**
 * Draws the panel with its lower left corner at (`left`, `bottom`), at most
 * `maxWidth` by `maxHeight`, all in canvas pixels; `scale` is the pixel ratio.
 * Nothing is drawn when not one row fits.
 */
export function drawLegend(
  ctx: CanvasRenderingContext2D,
  items: readonly LegendItem[],
  options: {
    left: number;
    bottom: number;
    maxWidth: number;
    maxHeight: number;
    scale: number;
    getImage: GetImage;
  },
): void {
  const { scale, getImage } = options;
  const inner = Math.min(MAX_WIDTH, options.maxWidth / scale) - 2 * PAD;
  const { shown, more } = fitLines(linesOf(items), options.maxHeight / scale - 2 * PAD);
  if (shown.length === 0 || inner < 60) return;

  ctx.save();
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const font = (weight: number, size = 12) => {
    ctx.font = `${weight} ${size}px system-ui, sans-serif`;
  };
  const symbolsWidth = (symbols: LegendSymbol[]) => symbols.length * (SWATCH_WIDTH + 4) + 4;
  const fonts = { title: 600, heading: 400, row: 400, gradient: 400, more: 400 };

  // Measured first, for a panel no wider than its text.
  let width = 0;
  const texts = shown.map((line) => {
    font(fonts[line.kind]);
    if (line.kind === "gradient") {
      width = Math.max(width, Math.min(line.gradient.marks ? 200 : 160, inner));
      return "";
    }
    const indent = line.kind === "row" ? symbolsWidth(line.symbols) : 0;
    const text = cut(
      ctx,
      line.kind === "more" ? moreText(line.count) : line.text,
      Math.max(0, inner - indent),
    );
    width = Math.max(width, Math.min(inner, indent + ctx.measureText(text).width));
    return text;
  });
  const note = more > 0 ? moreText(more) : "";
  font(400);
  width = Math.max(width, ctx.measureText(note).width);
  const height =
    shown.reduce((sum, line) => sum + HEIGHT[line.kind], 0) + (note ? HEIGHT.heading : 0) + 2 * PAD;

  ctx.translate(options.left, options.bottom - height * scale);
  ctx.scale(scale, scale);
  ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
  ctx.fillRect(0, 0, width + 2 * PAD, height);
  ctx.beginPath();
  ctx.rect(0, 0, width + 2 * PAD, height);
  ctx.clip();

  let y = PAD;
  shown.forEach((line, index) => {
    const middle = y + HEIGHT[line.kind] / 2;
    if (line.kind === "gradient") {
      drawGradient(ctx, line.gradient, PAD, y + 2, width);
    } else {
      let x = PAD;
      if (line.kind === "row") {
        for (const symbol of line.symbols) {
          drawSymbol(ctx, symbol, x, middle - SWATCH_HEIGHT / 2, getImage);
          x += SWATCH_WIDTH + 4;
        }
        x += 4;
      }
      font(fonts[line.kind]);
      ctx.fillStyle = line.kind === "heading" || line.kind === "more" ? MUTED : TEXT;
      ctx.fillText(texts[index] ?? "", x, middle);
    }
    y += HEIGHT[line.kind];
  });
  if (note) {
    font(400);
    ctx.fillStyle = MUTED;
    ctx.fillText(note, PAD, y + HEIGHT.heading / 2);
  }
  ctx.restore();
}

function drawGradient(
  ctx: CanvasRenderingContext2D,
  gradient: LegendGradient,
  x: number,
  y: number,
  width: number,
) {
  const fill = ctx.createLinearGradient(x, 0, x + width, 0);
  for (const { at, color } of gradient.stops) fill.addColorStop(at, color);
  ctx.globalAlpha = gradient.opacity;
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, width, 11);
  ctx.globalAlpha = 0.4;
  ctx.strokeStyle = NEUTRAL;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, width - 1, 10);
  ctx.globalAlpha = 1;
  ctx.font = "400 11px system-ui, sans-serif";
  ctx.fillStyle = TEXT;
  for (const { at, text } of middleMarks(
    gradient.marks,
    width,
    (part) => ctx.measureText(part).width,
  )) {
    ctx.fillRect(x + at * width - 0.5, y + 11, 1, 3);
    ctx.fillText(text, x + at * width - ctx.measureText(text).width / 2, y + 20);
  }
  const half = width / 2 - 4;
  ctx.fillText(cut(ctx, gradient.from, half), x, y + 20);
  const to = cut(ctx, gradient.to, half);
  ctx.fillText(to, x + width - ctx.measureText(to).width, y + 20);
}

/** The same pictures as Legend.tsx draws in SVG. */
function drawSymbol(
  ctx: CanvasRenderingContext2D,
  symbol: LegendSymbol,
  x: number,
  y: number,
  getImage: GetImage,
) {
  ctx.save();
  ctx.translate(x, y);
  /** Strokes the current path. */
  const stroke = (
    color: string,
    width: number,
    opacity: number,
    dash: number[] = [],
    round = false,
  ) => {
    ctx.lineCap = round ? "round" : "butt";
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.globalAlpha = opacity;
    ctx.setLineDash(dash);
    ctx.stroke();
  };
  const outlined = (outline: Stroke | undefined) => {
    if (!outline) return;
    const width = outlineWidth(outline);
    stroke(outline.color, width, outline.opacity, dashes(outline, width), outline.round);
  };
  const box = () => {
    ctx.beginPath();
    ctx.rect(2, 2, 20, 12);
  };
  const fill = (color: string, opacity: number) => {
    ctx.fillStyle = color;
    ctx.globalAlpha = opacity;
    ctx.fill();
  };
  const neutral = () => {
    box();
    fill(NEUTRAL, 0.15);
    stroke(NEUTRAL, 1, 1, [2, 2]);
  };
  switch (symbol.kind) {
    case "fill": {
      const { color, opacity, outline } = symbol;
      box();
      stroke(NEUTRAL, (outline ? outlineWidth(outline) : 0) + 1, 0.4);
      if (color !== null) fill(color, opacity);
      outlined(outline);
      break;
    }
    case "line": {
      const scale = strokeScale(symbol.strokes);
      const widths = symbol.strokes.map((item) => Math.max(1, item.width * scale));
      ctx.beginPath();
      ctx.moveTo(1, 8);
      ctx.lineTo(23, 8);
      stroke(NEUTRAL, Math.max(...widths) + 1, 0.25);
      symbol.strokes.forEach((item, index) => {
        const width = widths[index] ?? 1;
        stroke(item.color, width, item.opacity, dashes(item, width), item.round);
      });
      break;
    }
    case "circle": {
      const { color, opacity, outline } = symbol;
      const width = outline ? outlineWidth(outline) : 0;
      const radius = circleRadius(symbol.radius, outline);
      const path = (r: number) => {
        ctx.beginPath();
        ctx.arc(12, 8, r, 0, 2 * Math.PI);
      };
      path(radius + width);
      stroke(NEUTRAL, 1, 0.4);
      path(radius);
      if (color !== null) fill(color, opacity);
      path(radius + width / 2);
      outlined(outline);
      break;
    }
    case "icon": {
      const icon = iconCanvas(getImage, symbol.image, symbol.color);
      if (!icon) {
        neutral();
        break;
      }
      const scale = Math.min(SWATCH_WIDTH / icon.width, SWATCH_HEIGHT / icon.height);
      const [width, height] = [icon.width * scale, icon.height * scale];
      ctx.globalAlpha = symbol.opacity;
      ctx.drawImage(icon, (SWATCH_WIDTH - width) / 2, (SWATCH_HEIGHT - height) / 2, width, height);
      break;
    }
    case "unknown":
      neutral();
  }
  ctx.restore();
}
