/**
 * A map's page as its author designed it (D-203): panels at their places, docked
 * at the edges, or on a phone in a sheet from below. Loaded only for a map that
 * has a design; the pieces go into the slots around the map that `ViewerMap` and
 * the editor have, so that the map itself is never drawn anew.
 *
 * The `karta-…` class names and `data-…` attributes are for own CSS and are
 * documented: they stay the same between versions.
 */
import {
  inSheet,
  isDocked,
  type PagePanel,
  type PanelPlace,
  showsOn,
} from "@karta/job-types/map-page";
import { type CSSProperties, useId, useLayoutEffect, useRef, useState } from "react";
import { LuChevronDown, LuChevronUp } from "react-icons/lu";
import { BlockView } from "./blocks.tsx";
import { usePage } from "./context.ts";
import { SectionButton } from "./LayerSwitcher.tsx";
import { insideLook, lookStyle } from "./look.ts";

export const DEFAULT_WIDTH = 320;
export const DEFAULT_OFFSET: readonly [number, number] = [10, 10];

const size = (width: number | "auto") => (width === "auto" ? "max-content" : `${width}px`);

type Dock = Extract<PanelPlace, `dock-${string}`>;

/** The panels that show on this screen; on a phone without those in the sheet. */
function usePanels(): { placed: PagePanel[]; sheet: PagePanel[] } {
  const { design, screen } = usePage();
  const shown = design.panels.filter((panel) => showsOn(panel, screen));
  if (!screen.phone) return { placed: shown, sheet: [] };
  const sheet = shown.filter(inSheet);
  const order = (panel: PagePanel) => panel.phoneOrder ?? design.panels.indexOf(panel);
  return {
    placed: shown.filter((panel) => !sheet.includes(panel)),
    sheet: sheet.sort((a, b) => order(a) - order(b)),
  };
}

/** Panels docked at one edge: the map gives them room. */
export function PageDock({ side }: { side: Dock }) {
  const panels = usePanels().placed.filter((panel) => panel.place === side);
  if (panels.length === 0) return null;
  const column = side === "dock-left" || side === "dock-right";
  return (
    <div
      className={`karta-dock flex shrink-0 ${column ? "h-full max-w-[60%] overflow-hidden" : "max-h-[50%] flex-col overflow-hidden"}`}
      data-place={side}
    >
      {panels.map((panel) => (
        <Panel key={panel.id} panel={panel} />
      ))}
    </div>
  );
}

/** Where the panels at one place stand, and how they line up. */
const ANCHORS: Record<Exclude<PanelPlace, Dock>, string> = {
  "top-left": "top-0 left-0 items-start",
  top: "top-0 left-1/2 -translate-x-1/2 items-center",
  "top-right": "top-0 right-0 items-end",
  left: "top-1/2 left-0 -translate-y-1/2 items-start",
  center: "top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 items-center",
  right: "top-1/2 right-0 -translate-y-1/2 items-end",
  // The last leave the attribution free, which always shows.
  "bottom-left": "bottom-0 left-0 items-start justify-end",
  bottom: "bottom-7 left-1/2 -translate-x-1/2 items-center justify-end",
  "bottom-right": "right-0 bottom-7 items-end justify-end",
};

/** The panels that float over the map. */
export function PageAnchors() {
  const { placed } = usePanels();
  const { phone } = usePage().screen;
  return Object.entries(ANCHORS).map(([place, position]) => {
    const panels = placed.filter((panel) => panel.place === place);
    if (panels.length === 0) return null;
    return (
      <div
        key={place}
        data-place={place}
        className={`karta-anchor pointer-events-none absolute z-10 flex max-h-full max-w-full flex-col ${position} ${
          // On a phone, the attribution takes the whole width.
          phone && place === "bottom-left" ? "mb-7" : ""
        }`}
      >
        {panels.map((panel) => (
          <Panel key={panel.id} panel={panel} />
        ))}
      </div>
    );
  });
}

/** The height of the folded sheet before it is measured: its button and four lines. */
const FOLDED_SHEET = 124;

/**
 * On a phone: the panels one after the other, from below. Folded, the map keeps the
 * rest. Opened, the sheet lies over the map: the map keeps its size, so what it shows
 * and what the numbers and charts count stay the same.
 */
export function PageSheet({ startOpen = false }: { startOpen?: boolean }) {
  const { sheet } = usePanels();
  const [open, setOpen] = useState(startOpen);
  const id = useId();
  const sheetRef = useRef<HTMLElement>(null);
  // The room the folded sheet takes from the map. It is not measured while open.
  const [room, setRoom] = useState(FOLDED_SHEET);
  const some = sheet.length > 0;
  useLayoutEffect(() => {
    const element = sheetRef.current;
    if (!element || open || !some) return;
    const measure = () => setRoom(element.offsetHeight || FOLDED_SHEET);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, some]);
  if (!some) return null;
  const Chevron = open ? LuChevronDown : LuChevronUp;
  return (
    <>
      <div aria-hidden className="shrink-0" style={{ height: room }} />
      <section
        ref={sheetRef}
        aria-label="About this map"
        className="karta-sheet absolute inset-x-0 bottom-0 z-20 flex max-h-[65%] flex-col rounded-t-xl border-t border-neutral-200 bg-surface text-neutral-900 shadow-[0_-2px_10px_rgb(0_0_0/0.12)]"
      >
        <button
          type="button"
          aria-label={open ? "Show less" : "Show more"}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className="flex h-7 w-full shrink-0 items-center justify-center text-neutral-500 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600"
        >
          <Chevron className="size-5" aria-hidden />
        </button>
        {/* It scrolls, so the keyboard must reach it even when it holds only text. */}
        <section
          id={id}
          aria-label="Contents"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region takes the focus
          tabIndex={0}
          className={`min-h-0 overflow-y-auto pb-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600 ${open ? "" : "max-h-24"}`}
        >
          {sheet.map((panel) => (
            <Panel key={panel.id} panel={panel} inSheet />
          ))}
        </section>
      </section>
    </>
  );
}

/**
 * The width and the distances of a panel that isn't in the sheet, as custom properties:
 * own CSS can change them.
 */
function placeStyle(panel: PagePanel): Record<string, string | undefined> {
  const width = panel.width ?? DEFAULT_WIDTH;
  if (isDocked(panel.place)) {
    const column = panel.place === "dock-left" || panel.place === "dock-right";
    return column ? { "--karta-width": size(width), "--karta-max-width": "100%" } : {};
  }
  const [x, y] = panel.offset ?? DEFAULT_OFFSET;
  // Its own share of the edges, and the space to its neighbours at the same place.
  return {
    "--karta-margin": `${y}px ${x}px`,
    "--karta-width": size(width),
    "--karta-max-width": `calc(100cqw - ${2 * x}px)`,
    "--karta-max-height": `calc(${panel.maxHeight ?? 100}cqh - ${2 * y + 28}px)`,
  };
}

function Panel({ panel, inSheet: sheet = false }: { panel: PagePanel; inSheet?: boolean }) {
  const { screen, design } = usePage();
  const id = useId();
  const [open, setOpen] = useState(!panel.folded);
  const [folded, setFolded] = useState(panel.folded);
  if (folded !== panel.folded) {
    // The author changed how it starts.
    setFolded(panel.folded);
    setOpen(!panel.folded);
  }
  const blocks = panel.blocks.filter((block) => showsOn(block, screen));
  const docked = isDocked(panel.place) && !sheet;
  const shown = open || !panel.heading;
  const surface =
    panel.plain || sheet ? "" : docked ? "karta-box karta-box-docked" : "karta-box overflow-hidden";
  const look = lookStyle(panel.look, design.look);
  return (
    <section
      aria-label={panel.heading || panel.name || undefined}
      className={`karta-panel pointer-events-auto flex min-h-0 flex-col text-neutral-900 ${docked ? "min-w-0 overflow-hidden" : ""} ${sheet && panel.look?.background ? "bg-surface" : ""} ${surface} ${panel.plain && !sheet ? "karta-panel-plain" : ""}`}
      style={(sheet ? look : { ...look, ...placeStyle(panel) }) as CSSProperties}
      data-id={panel.id}
      data-panel={panel.id}
    >
      {panel.heading && (
        <div className={`shrink-0 ${panel.plain && !sheet ? "" : "px-4 pt-2 last:pb-2"}`}>
          <SectionButton
            label={panel.heading}
            open={open}
            controls={id}
            onToggle={() => setOpen(!open)}
          />
        </div>
      )}
      <div
        id={id}
        hidden={!shown}
        className={`karta-blocks min-h-0 ${shown ? "flex" : ""} ${
          docked && !panel.place.endsWith("left") && !panel.place.endsWith("right")
            ? "flex-row flex-wrap items-center"
            : "flex-col"
        } ${sheet ? "px-4 py-1.5" : `overflow-y-auto ${panel.plain ? "" : "karta-blocks-padded"}`}`}
      >
        {blocks.map((block) => (
          <div
            key={block.id}
            className={`karta-block karta-${block.type} max-w-full min-w-0 shrink-0 ${block.look ? "karta-block-box" : ""}`}
            style={lookStyle(block.look, insideLook(design.look ?? {}, panel.look ?? {}), "block")}
            data-id={block.id}
            data-block={block.id}
          >
            <BlockView block={block} panel={panel} />
          </div>
        ))}
      </div>
    </section>
  );
}
