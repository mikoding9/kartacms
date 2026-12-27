/**
 * A legend on a page (D-160): the viewer, the catalogue and the admin's
 * editors. No Base UI: the viewer uses it. Pages whose Tailwind scans only
 * their own folder must add this one with `@source`.
 *
 * The swatches are decoration for a screen reader; the text says the rest.
 */
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { type GetImage, iconCanvas } from "./icon.ts";
import { middleMarks } from "./marks.ts";
import {
  circleRadius,
  dashes,
  outlineWidth,
  POINT_WIDTH,
  SWATCH_HEIGHT,
  SWATCH_WIDTH,
  strokeScale,
} from "./swatch.ts";
import type { Legend, LegendBlock, LegendGradient, LegendSymbol } from "./types.ts";

export function LegendView({
  legend,
  getImage,
  limit = Number.POSITIVE_INFINITY,
}: {
  legend: Legend;
  getImage: GetImage;
  /** Longer lists show this many rows and a "Show all" button. */
  limit?: number;
}) {
  const { more = 0 } = legend;
  return (
    <div className="space-y-2 text-xs text-neutral-700">
      {legend.blocks.map((block, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks have no other identity.
        <Block key={index} block={block} getImage={getImage} limit={limit} cut={more > 0} />
      ))}
      {more > 0 && <p>and {more} more</p>}
    </div>
  );
}

function Block({
  block,
  getImage,
  limit,
  cut,
}: {
  block: LegendBlock;
  getImage: GetImage;
  limit: number;
  /** The legend itself leaves rows out: this block may not hold them all. */
  cut: boolean;
}) {
  const id = useId();
  const [all, setAll] = useState(false);
  const heading = block.heading !== null && (
    <p className="mb-0.5 font-medium text-neutral-600 [overflow-wrap:anywhere]">{block.heading}</p>
  );
  if (block.kind === "gradient") {
    return (
      <div>
        {heading}
        <GradientBar gradient={block.gradient} />
      </div>
    );
  }
  const long = block.rows.length > limit;
  // A row's text starts at the same place in the whole block.
  const narrow = block.rows.every((row) => onlyPoints(row.symbols));
  const rows = long && !all ? block.rows.slice(0, limit) : block.rows;
  return (
    <div>
      {heading}
      <ul id={id} className="space-y-0.5">
        {rows.map((row) => (
          <li key={row.key} className="flex items-start gap-1.5">
            <Swatch symbols={row.symbols} getImage={getImage} narrow={narrow} />
            {row.label !== null && (
              <span className="min-w-0 leading-4 [overflow-wrap:anywhere]">{row.label}</span>
            )}
          </li>
        ))}
      </ul>
      {long && (
        <button
          type="button"
          aria-expanded={all}
          aria-controls={id}
          onClick={() => setAll((value) => !value)}
          className="mt-1 rounded font-medium text-link underline underline-offset-2 hover:text-link-strong focus-visible:outline-2 focus-visible:outline-primary-600"
        >
          {all ? "Show fewer" : `Show ${cut ? "" : "all "}${block.rows.length}`}
        </button>
      )}
    </div>
  );
}

/** In pixels, with values under the colours. */
const BAR_WIDTH = 176;

function GradientBar({ gradient }: { gradient: LegendGradient }) {
  const stops = gradient.stops.map(({ at, color }) => `${color} ${at * 100}%`).join(", ");
  // Measured by the digits' width: the bar is never narrower than this.
  const middle = middleMarks(gradient.marks, BAR_WIDTH, (text) => text.length * 6.8);
  return (
    <div style={gradient.marks && { minWidth: BAR_WIDTH }}>
      <div aria-hidden className="rounded-sm bg-white">
        <div
          style={{
            backgroundImage: `linear-gradient(to right, ${stops})`,
            opacity: gradient.opacity,
          }}
          className="h-2.5 w-full rounded-sm outline outline-1 -outline-offset-1 outline-neutral-500/40"
        />
      </div>
      <p className="relative mt-0.5 flex justify-between gap-2">
        <span>{gradient.from}</span>
        {middle.map(({ at, text }) => (
          <Fragment key={at}>
            <span className="sr-only">, </span>
            <span
              className="absolute -translate-x-1/2 before:absolute before:-top-0.5 before:left-1/2 before:h-1 before:w-px before:bg-neutral-500"
              style={{ left: `${at * 100}%` }}
            >
              {text}
            </span>
          </Fragment>
        ))}
        <span className="sr-only"> to </span>
        <span className="text-right">{gradient.to}</span>
      </p>
    </div>
  );
}

const onlyPoints = (symbols: readonly LegendSymbol[]) =>
  symbols.every((symbol) => symbol.kind === "circle");

/** One row's pictures, side by side. */
export function Swatch({
  symbols,
  getImage,
  narrow = onlyPoints(symbols),
}: {
  symbols: readonly LegendSymbol[];
  getImage: GetImage;
  /** Without the room at the sides that lines and areas need. */
  narrow?: boolean;
}) {
  const width = narrow ? POINT_WIDTH : SWATCH_WIDTH;
  return (
    <span aria-hidden className="inline-flex shrink-0 gap-1 text-neutral-500">
      {symbols.map((symbol, index) =>
        symbol.kind === "icon" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: symbols have no other identity.
          <Icon key={index} symbol={symbol} getImage={getImage} />
        ) : (
          <svg
            // biome-ignore lint/suspicious/noArrayIndexKey: symbols have no other identity.
            key={index}
            aria-hidden="true"
            width={width}
            height={SWATCH_HEIGHT}
            viewBox={`${(SWATCH_WIDTH - width) / 2} 0 ${width} ${SWATCH_HEIGHT}`}
          >
            <Shape symbol={symbol} />
          </svg>
        ),
      )}
    </span>
  );
}

/**
 * A hairline in the text's colour behind every shape: white on white is still seen.
 * Translucent colours lie on white in the dark theme too, as on a light basemap.
 */
function Shape({ symbol }: { symbol: Exclude<LegendSymbol, { kind: "icon" }> }) {
  switch (symbol.kind) {
    case "fill": {
      const { color, opacity, outline } = symbol;
      const width = outline ? outlineWidth(outline) : 0;
      const box = { x: 2, y: 2, width: 20, height: 12, rx: 1 };
      return (
        <>
          <rect
            {...box}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.4}
            strokeWidth={width + 1}
          />
          {color !== null && opacity < 1 && <rect {...box} fill="#ffffff" />}
          {color !== null && <rect {...box} fill={color} fillOpacity={opacity} />}
          {outline && (
            <rect
              {...box}
              fill="none"
              stroke={outline.color}
              strokeOpacity={outline.opacity}
              strokeWidth={width}
              strokeDasharray={dashes(outline, width)?.join(" ")}
              strokeLinecap={outline.round && "round"}
            />
          )}
        </>
      );
    }
    case "line": {
      const scale = strokeScale(symbol.strokes);
      const widths = symbol.strokes.map((stroke) => Math.max(1, stroke.width * scale));
      const line = { x1: 1, y1: 8, x2: 23, y2: 8 };
      return (
        <>
          <line
            {...line}
            stroke="currentColor"
            strokeOpacity={0.25}
            strokeWidth={Math.max(...widths) + 1}
          />
          {symbol.strokes.map((stroke, index) => (
            <line
              // biome-ignore lint/suspicious/noArrayIndexKey: strokes have no other identity.
              key={index}
              {...line}
              stroke={stroke.color}
              strokeOpacity={stroke.opacity}
              strokeWidth={widths[index]}
              strokeDasharray={dashes(stroke, widths[index] ?? 1)?.join(" ")}
              strokeLinecap={stroke.round && "round"}
            />
          ))}
        </>
      );
    }
    case "circle": {
      const { color, opacity, outline } = symbol;
      const width = outline ? outlineWidth(outline) : 0;
      const radius = circleRadius(symbol.radius, outline);
      const at = { cx: 12, cy: 8 };
      return (
        <>
          <circle
            {...at}
            r={radius + width}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.4}
            strokeWidth={1}
          />
          {color !== null && opacity < 1 && <circle {...at} r={radius} fill="#ffffff" />}
          {color !== null && <circle {...at} r={radius} fill={color} fillOpacity={opacity} />}
          {outline && (
            <circle
              {...at}
              r={radius + width / 2}
              fill="none"
              stroke={outline.color}
              strokeOpacity={outline.opacity}
              strokeWidth={width}
            />
          )}
        </>
      );
    }
    case "unknown":
      return <Neutral />;
  }
}

/** "Drawn by a rule the legend does not read", and an icon that has not arrived. */
const Neutral = () => (
  <rect
    x={2}
    y={2}
    width={20}
    height={12}
    rx={1}
    fill="currentColor"
    fillOpacity={0.15}
    stroke="currentColor"
    strokeDasharray="2 2"
  />
);

function Icon({
  symbol,
  getImage,
}: {
  symbol: Extract<LegendSymbol, { kind: "icon" }>;
  getImage: GetImage;
}) {
  const { image, color, opacity } = symbol;
  const ref = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const icon = iconCanvas(getImage, image, color);
    const canvas = ref.current;
    if (icon && canvas) {
      canvas.width = icon.width;
      canvas.height = icon.height;
      canvas.getContext("2d")?.drawImage(icon, 0, 0);
    }
    setDrawn(icon !== null);
  }, [getImage, image, color]);
  return (
    <>
      <canvas ref={ref} hidden={!drawn} style={{ opacity }} className="h-4 w-6 object-contain" />
      {!drawn && (
        <svg
          aria-hidden="true"
          width={SWATCH_WIDTH}
          height={SWATCH_HEIGHT}
          viewBox={`0 0 ${SWATCH_WIDTH} ${SWATCH_HEIGHT}`}
        >
          <Neutral />
        </svg>
      )}
    </>
  );
}
