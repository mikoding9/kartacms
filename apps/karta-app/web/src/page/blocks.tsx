/** The blocks of a map's page (D-203). */
import {
  type BlockOf,
  type ButtonAction,
  filtersThisMap,
  type MapTool,
  type PageBlock,
  type PagePanel,
  safeAddress,
} from "@karta/job-types/map-page";
import type { Marker } from "maplibre-gl";
import { lazy, type ReactNode, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  LuCompass,
  LuImageDown,
  LuLocateFixed,
  LuMaximize,
  LuMinus,
  LuPlus,
  LuRuler,
  LuScanSearch,
  LuSquareDashed,
} from "react-icons/lu";
import { MarkdownText } from "../fields/MarkdownText.tsx";
import { inlineSymbols } from "../legend/derive.ts";
import { LegendView, Swatch } from "../legend/Legend.tsx";
import { layerList } from "../viewer/style.ts";
import { usePage } from "./context.ts";
import { LayerSwitcher, LEGEND_ROWS, SectionButton } from "./LayerSwitcher.tsx";

/** Only a page that has a chart, a number or a filter loads them (D-214). */
const DataBlockView = lazy(() => import("./data/DataBlocks.tsx"));

export function BlockView({ block, panel }: { block: PageBlock; panel: PagePanel }): ReactNode {
  switch (block.type) {
    case "title":
      return <Title block={block} />;
    case "text":
      return <Text block={block} />;
    case "picture":
      return <Picture block={block} />;
    case "button":
      return <ActionButton block={block} />;
    case "layers":
      return <Layers block={block} />;
    case "legend":
      return <LegendBlock block={block} />;
    case "search":
      return <Search block={block} />;
    case "basemaps":
      return <Basemaps block={block} />;
    case "views":
      return <Views block={block} />;
    case "tools":
      return <Tools block={block} panel={panel} />;
    case "scale":
      return <Scale block={block} />;
    case "number":
    case "chart":
    case "filter":
      return (
        <Suspense>
          <DataBlockView block={block} />
        </Suspense>
      );
    case "divider":
      return <Divider block={block} />;
    case "closed":
      // Only in the editor: visitors get nothing of it (D-223).
      return <p className="text-sm text-neutral-500">Hidden: about a layer you can't see.</p>;
  }
}

export const ALIGN = { start: "text-left", center: "text-center", end: "text-right" } as const;
export const SIZES = {
  s: "text-sm",
  m: "text-base",
  l: "text-xl leading-snug",
  xl: "text-3xl leading-tight",
} as const;
export const FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600";

function Title({ block: { text, size = "m", align = "start" } }: { block: BlockOf<"title"> }) {
  const { title } = usePage();
  // The map's own title is the page's heading; another is one below it.
  const Heading = text === undefined ? "h1" : "h2";
  return (
    <Heading className={`font-semibold [overflow-wrap:anywhere] ${SIZES[size]} ${ALIGN[align]}`}>
      {text ?? title}
    </Heading>
  );
}

/** With a heading, a section that folds. */
export function Section({
  heading,
  folded = false,
  children,
}: {
  heading: string | undefined;
  folded?: boolean | undefined;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(!folded);
  if (!heading) return children;
  return (
    <>
      <SectionButton
        label={heading}
        open={open}
        controls={id}
        onToggle={() => setOpen((value) => !value)}
      />
      <div id={id} hidden={!open}>
        {children}
      </div>
    </>
  );
}

function Text({ block }: { block: BlockOf<"text"> }) {
  const { description } = usePage();
  const text = block.text ?? description ?? "";
  if (text.trim() === "") return null;
  return (
    <Section key={String(block.folded)} heading={block.heading} folded={block.folded}>
      <div className={`text-sm text-neutral-700 ${ALIGN[block.align ?? "start"]}`}>
        <MarkdownText text={text} breaks={block.text === undefined} linksHere />
      </div>
    </Section>
  );
}

/** The picture's address, once it is known; null while it is fetched or when it can't be. */
function usePicture(name: string | null): string | null {
  const { picture } = usePage();
  const [found, setFound] = useState<{ name: string; url: string } | null>(null);
  const now = useMemo(() => (name ? picture(name) : null), [name, picture]);
  useEffect(() => {
    if (!name || !now || typeof now === "string") return;
    let gone = false;
    now.then(
      (url) => !gone && setFound({ name, url }),
      () => {},
    );
    return () => {
      gone = true;
    };
  }, [name, now]);
  if (typeof now === "string") return now;
  return found?.name === name ? found.url : null;
}

const JUSTIFY = { start: "justify-start", center: "justify-center", end: "justify-end" } as const;

function Picture({ block }: { block: BlockOf<"picture"> }) {
  const src = usePicture(block.image);
  const href = block.href ? safeAddress(block.href) : null;
  if (!src) return null;
  const image = (
    <img
      src={src}
      alt={block.alt ?? ""}
      style={{ maxHeight: block.height }}
      className="max-w-full rounded-sm object-contain"
    />
  );
  return (
    <div className={`flex ${JUSTIFY[block.align ?? "start"]}`}>
      {href ? (
        <a href={href} className={FOCUS} {...targetOf(href)}>
          {image}
        </a>
      ) : (
        image
      )}
    </div>
  );
}

const VARIANTS = {
  filled: "bg-primary-600 px-3 py-1.5 text-on-primary hover:bg-primary-700",
  outline: "border border-neutral-300 bg-surface px-3 py-1.5 hover:bg-neutral-100",
  link: "text-link underline underline-offset-2 hover:text-link-strong",
} as const;

function ActionButton({ block }: { block: BlockOf<"button"> }) {
  const { onFit, onView } = usePage();
  const { action, variant = "filled", wide = false } = block;
  const className = `karta-button inline-flex items-center justify-center rounded-md text-center text-sm font-medium ${VARIANTS[variant]} ${wide ? "w-full" : ""} ${FOCUS}`;
  const link = linkOf(action);
  if (link) {
    return (
      <a href={link.href} className={className} {...link.target}>
        {block.label}
      </a>
    );
  }
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        if (action.type === "fit") onFit?.();
        else if (action.type === "view") onView(action.view);
      }}
    >
      {block.label}
    </button>
  );
}

function linkOf(action: ButtonAction) {
  if (action.type !== "link") return null;
  const href = safeAddress(action.href);
  if (!href) return null;
  return { href, target: targetOf(href, action.newTab) };
}

/** In a frame, too, a link opens a page of its own: the frame is for the map. Another filter stays. */
const targetOf = (href: string, newTab = true) =>
  filtersThisMap(href) || (!newTab && window.self === window.top)
    ? {}
    : { target: "_blank", rel: "noopener noreferrer" };

/** The layers a block names, or all. */
function useLayers(only: readonly string[] | undefined) {
  const { layers } = usePage();
  return useMemo(
    () => (only ? layers.filter((layer) => only.includes(layer.layerId)) : layers),
    [layers, only],
  );
}

function Layers({ block }: { block: BlockOf<"layers"> }) {
  const { groups, visible, legends, getImage, onToggle } = usePage();
  const layers = useLayers(block.only);
  const list = useMemo(
    () => layerList({ layers: [...layers], groups: [...groups] }),
    [layers, groups],
  );
  if (list.length === 0) return null;
  return (
    <Section key={String(block.folded)} heading={block.heading} folded={block.folded}>
      <fieldset className="min-w-0">
        <legend className="sr-only">{block.heading || "Layers"}</legend>
        <LayerSwitcher
          list={list}
          visible={visible}
          legends={legends}
          getImage={getImage}
          onToggle={onToggle}
          switches={block.switches}
          legend={block.legend}
        />
      </fieldset>
    </Section>
  );
}

function LegendBlock({ block }: { block: BlockOf<"legend"> }) {
  const { visible, legends, getImage } = usePage();
  const layers = useLayers(block.only);
  const shown = [...layers].reverse().flatMap((layer) => {
    const legend = visible[layer.layerId] !== false && legends.get(layer.layerId);
    return legend ? [{ layer, legend }] : [];
  });
  if (shown.length === 0) return null;
  return (
    <Section key={String(block.folded)} heading={block.heading} folded={block.folded}>
      <div className="space-y-2">
        {shown.map(({ layer, legend }) => {
          // One layer alone needs no name under the block's own heading.
          const named = shown.length > 1 || !block.heading;
          const inline = named && inlineSymbols(legend);
          return (
            <div key={layer.layerId} className="karta-layer" data-layer={layer.slug}>
              {named && (
                <p
                  className={`flex items-start gap-1.5 text-sm font-medium ${inline ? "" : "mb-0.5"}`}
                >
                  {inline && (
                    <span className="mt-0.5 flex shrink-0">
                      <Swatch symbols={inline} getImage={getImage} />
                    </span>
                  )}
                  <span className="min-w-0 [overflow-wrap:anywhere]">{layer.title}</span>
                </p>
              )}
              {!inline && <LegendView legend={legend} getImage={getImage} limit={LEGEND_ROWS} />}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function Search({ block }: { block: BlockOf<"search"> }) {
  return usePage().search?.(block.placeholder) ?? null;
}

function Basemaps({ block }: { block: BlockOf<"basemaps"> }) {
  const { basemaps, basemap, onBasemap } = usePage();
  const name = useId();
  if (basemaps.length < 2) return null;
  // The map's own is always there; another block may offer others.
  const offered = basemaps.filter(({ id }, at) => at === 0 || block.basemaps.includes(id));
  return (
    <fieldset className="min-w-0">
      <legend className={block.heading ? "mb-1 text-xs font-medium text-neutral-600" : "sr-only"}>
        {block.heading || "Basemap"}
      </legend>
      {offered.map((item) => (
        <label
          key={item.id}
          className="flex cursor-pointer items-start gap-1.5 py-0.5 text-sm pointer-coarse:py-1.5"
        >
          <input
            type="radio"
            name={name}
            checked={item.id === (basemap ?? basemaps[0]?.id)}
            onChange={() => onBasemap(item.id)}
            className={`mt-[3px] size-3.5 shrink-0 accent-primary-600 ${FOCUS}`}
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">{item.name}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** Saved views to go to (D-206). */
function Views({ block }: { block: BlockOf<"views"> }) {
  const { design, view, onView } = usePage();
  const views = (design.views ?? []).filter(({ id }) => block.only?.includes(id) ?? true);
  if (views.length === 0) return null;
  return (
    <fieldset className="min-w-0">
      <legend className={block.heading ? "mb-1 text-xs font-medium text-neutral-600" : "sr-only"}>
        {block.heading || "Views"}
      </legend>
      <div className={`flex gap-1 ${block.direction === "row" ? "flex-wrap" : "flex-col"}`}>
        {views.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={item.id === view}
            data-id={item.id}
            onClick={() => onView(item.id)}
            className={`karta-view rounded-md border border-neutral-200 px-2.5 py-1 text-left text-sm [overflow-wrap:anywhere] hover:bg-neutral-100 aria-pressed:border-primary-600 aria-pressed:bg-primary-100 aria-pressed:text-primary-800 ${FOCUS}`}
          >
            {item.name}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

const TOOL =
  "flex size-[29px] items-center justify-center text-neutral-800 hover:bg-neutral-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600 aria-pressed:bg-primary-100 aria-pressed:text-primary-800 aria-disabled:opacity-50";

function Tools({ block, panel }: { block: BlockOf<"tools">; panel: PagePanel }) {
  const { onFit, measure, onMeasure, map } = usePage();
  const row = block.direction === "row";
  const tool = (label: string, icon: ReactNode, onClick: () => void, pressed?: boolean) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={TOOL}
    >
      {icon}
    </button>
  );
  const draw: Record<MapTool, () => ReactNode> = {
    zoom: () => (
      <>
        {tool("Zoom in", <LuPlus className="size-4" aria-hidden />, () => map?.zoomIn())}
        {tool("Zoom out", <LuMinus className="size-4" aria-hidden />, () => map?.zoomOut())}
      </>
    ),
    compass: () => <Compass />,
    fit: () => onFit && tool("Fit the map", <LuScanSearch className="size-4" aria-hidden />, onFit),
    locate: () => <Locate />,
    fullscreen: () => <Fullscreen />,
    distance: () =>
      tool(
        "Measure distance",
        <LuRuler className="size-4" aria-hidden />,
        () => onMeasure(measure === "distance" ? null : "distance"),
        measure === "distance",
      ),
    area: () =>
      tool(
        "Measure area",
        <LuSquareDashed className="size-4" aria-hidden />,
        () => onMeasure(measure === "area" ? null : "area"),
        measure === "area",
      ),
    download: () => <Download row={row} />,
  };
  return (
    <div
      role="toolbar"
      aria-label="Map tools"
      aria-orientation={row ? "horizontal" : "vertical"}
      className={`flex w-fit overflow-hidden karta-viewer-control ${
        row ? "divide-x divide-neutral-200" : "flex-col divide-y divide-neutral-200"
      } ${panel.place.endsWith("right") ? "ml-auto" : ""}`}
    >
      {block.tools.map((name) => (
        <div
          key={name}
          className={`karta-tool ${name === "zoom" ? `flex ${row ? "divide-x" : "flex-col divide-y"} divide-neutral-200` : ""}`}
          data-tool={name}
        >
          {draw[name]()}
        </div>
      ))}
    </div>
  );
}

function Compass() {
  const { map } = usePage();
  const icon = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!map) return;
    const turn = () => {
      // The icon's needle points north-east.
      if (icon.current) icon.current.style.rotate = `${-map.getBearing() - 45}deg`;
    };
    turn();
    map.on("rotate", turn);
    return () => {
      map.off("rotate", turn);
    };
  }, [map]);
  return (
    <button
      type="button"
      aria-label="Point north"
      title="Point north"
      onClick={() => map?.easeTo({ bearing: 0, pitch: 0 })}
      className={TOOL}
    >
      <span ref={icon} className="flex">
        <LuCompass className="size-4" aria-hidden />
      </span>
    </button>
  );
}

/** Not waited for by the page's parts: whoever has a map has loaded it. */
const maplibre = () => import("maplibre-gl");

function Locate() {
  const { map, onNotice } = usePage();
  const [busy, setBusy] = useState(false);
  const marker = useRef<Marker | null>(null);
  useEffect(() => () => void marker.current?.remove(), []);
  if (!("geolocation" in navigator)) return null;
  const locate = () => {
    if (!map || busy) return;
    setBusy(true);
    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        const at: [number, number] = [coords.longitude, coords.latitude];
        const { Marker } = await maplibre();
        setBusy(false);
        marker.current ??= new Marker({ color: "#1463ff" });
        marker.current.setLngLat(at).addTo(map);
        map.flyTo({ center: at, zoom: Math.max(map.getZoom(), 14) });
      },
      () => {
        setBusy(false);
        onNotice("Your browser did not say where you are.");
      },
      { timeout: 10_000, maximumAge: 60_000 },
    );
  };
  return (
    <button
      type="button"
      aria-label="Show where I am"
      title="Show where I am"
      aria-disabled={busy}
      onClick={locate}
      className={TOOL}
    >
      <LuLocateFixed className="size-4" aria-hidden />
    </button>
  );
}

function Fullscreen() {
  if (!document.fullscreenEnabled) return null;
  return (
    <button
      type="button"
      aria-label="Full screen"
      title="Full screen"
      onClick={() => {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void document.documentElement.requestFullscreen().catch(() => {});
      }}
      className={TOOL}
    >
      <LuMaximize className="size-4" aria-hidden />
    </button>
  );
}

/** Asks whether the picture gets the legend, where a visible layer has one. */
function Download({ row }: { row: boolean }) {
  const { legends, visible, onDownload, downloading } = usePage();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [withLegend, setWithLegend] = useState(true);
  const hasLegend = [...legends].some(([layer, legend]) => legend && visible[layer] !== false);
  /** Beside the button, where there is room. In the top layer no panel cuts it off. */
  const place = () => {
    const popup = box.current;
    const at = button.current?.getBoundingClientRect();
    if (!popup || !at) return;
    const { offsetWidth: width, offsetHeight: height } = popup;
    const within = (value: number, room: number) => Math.max(8, Math.min(value, room - 8));
    // Beside a column of tools, above or below a row, so that it covers none.
    if (row) {
      const above = at.top - height - 8;
      popup.style.left = `${within(at.left, window.innerWidth - width)}px`;
      popup.style.top = `${above > 8 ? above : at.bottom + 8}px`;
    } else {
      const before = at.left - width - 8;
      popup.style.left = `${before > 8 ? before : at.right + 8}px`;
      popup.style.top = `${within(at.top, window.innerHeight - height)}px`;
    }
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label="Download PNG"
        title="Download PNG"
        aria-disabled={downloading}
        {...(hasLegend && !downloading
          ? { popoverTarget: id }
          : { onClick: () => !downloading && onDownload(false) })}
        className={TOOL}
      >
        <LuImageDown className="size-4" aria-hidden />
      </button>
      {hasLegend && (
        <div
          ref={box}
          id={id}
          popover="auto"
          onToggle={(event) => event.newState === "open" && place()}
          className="karta-popover fixed m-0 w-48 rounded-lg border border-neutral-200 bg-surface p-3 text-sm text-neutral-900 shadow-md"
        >
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-primary-600"
              checked={withLegend}
              onChange={(event) => setWithLegend(event.target.checked)}
            />
            Include the legend
          </label>
          <button
            type="button"
            onClick={() => {
              box.current?.hidePopover();
              onDownload(withLegend);
            }}
            className={`mt-2.5 w-full rounded-md font-medium ${VARIANTS.filled} ${FOCUS}`}
          >
            Download
          </button>
        </div>
      )}
    </>
  );
}

/** MapLibre's own scale, put into the block. */
function Scale({ block: { unit = "metric" } }: { block: BlockOf<"scale"> }) {
  const { map } = usePage();
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!map) return;
    let gone = false;
    let remove = () => {};
    void maplibre().then(({ ScaleControl }) => {
      if (gone || !holder.current) return;
      const control = new ScaleControl({ unit });
      holder.current.append(control.onAdd(map));
      remove = () => control.onRemove();
    });
    return () => {
      gone = true;
      remove();
    };
  }, [map, unit]);
  return <div ref={holder} className="[&_.maplibregl-ctrl]:m-0" />;
}

function Divider({ block: { line = true, space } }: { block: BlockOf<"divider"> }) {
  const style = space === undefined ? undefined : { marginBlock: space / 2 };
  return line ? (
    <hr className="border-neutral-200" style={style} />
  ) : (
    <div aria-hidden style={{ height: space ?? 12 }} />
  );
}
