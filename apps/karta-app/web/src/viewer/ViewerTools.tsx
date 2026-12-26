/**
 * The viewer's tools (D-134 to D-136): one search box for a map's features and
 * for places, the measure and PNG buttons, and the measurement readout.
 */
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { LuImageDown, LuMapPin, LuRuler, LuSearch, LuSquareDashed, LuX } from "react-icons/lu";
import { formatLine } from "../fields/format.ts";
import type { MeasureMode } from "./measure.ts";
import {
  type FeatureHit,
  MIN_QUERY,
  type SearchHit,
  searchFeatures,
  searchPlaces,
} from "./search.ts";
import type { ViewerMeta } from "./style.ts";

/** Typing pauses this long before a search is sent. */
export const SEARCH_DEBOUNCE_MS = 300;

/** A touch screen has no Enter or Esc to tell of. */
const isTouch = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;

type Status = "idle" | "searching" | "done" | "failed";

const LIST_HEIGHT = 240;
const LIST_GAP = 4;

/**
 * Keeps the results at the search box, over the page: in the browser's top layer, as the
 * panels cut off what stands out of them. Above the box where there is more room.
 */
function useFloating(anchor: RefObject<HTMLElement | null>, shown: boolean) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!shown || !element) return;
    // Set here, not in the markup: a browser that can't show it would hide it.
    if (element.showPopover) {
      element.popover = "manual";
      element.showPopover();
    }
    const place = () => {
      const box = anchor.current?.getBoundingClientRect();
      if (!box) return;
      // The keyboard of a phone takes a part of the window.
      const view = window.visualViewport;
      const top = view?.offsetTop ?? 0;
      const bottom = top + (view?.height ?? window.innerHeight);
      const below = bottom - box.bottom - 2 * LIST_GAP;
      const above = box.top - top - 2 * LIST_GAP;
      const up = below < Math.min(LIST_HEIGHT, above);
      Object.assign(element.style, {
        left: `${box.left}px`,
        width: `${box.width}px`,
        maxHeight: `${Math.max(0, Math.min(LIST_HEIGHT, up ? above : below))}px`,
        top: up ? "auto" : `${box.bottom + LIST_GAP}px`,
        bottom: up ? `${window.innerHeight - box.top + LIST_GAP}px` : "auto",
      });
    };
    place();
    const stop = new AbortController();
    const { signal } = stop;
    window.addEventListener("resize", place, { signal });
    // What the box stands in may scroll.
    window.addEventListener("scroll", place, { signal, capture: true, passive: true });
    window.visualViewport?.addEventListener("resize", place, { signal });
    window.visualViewport?.addEventListener("scroll", place, { signal });
    return () => stop.abort();
  }, [anchor, shown]);
  return list;
}

/** The found attribute's settings on the map (D-158). */
const fieldOf = (meta: Pick<ViewerMeta, "layers">, hit: FeatureHit) =>
  meta.layers
    .find((layer) => layer.layerId === hit.layerId)
    ?.fields.find((field) => field.name === hit.attribute);

/** What was found, in a line, as the map's popups show it. */
const hitText = (meta: Pick<ViewerMeta, "layers">, hit: SearchHit) =>
  hit.kind === "feature" ? formatLine(hit.value, fieldOf(meta, hit)) : hit.label;

export function SearchBox({
  meta,
  getToken,
  fetchImpl,
  onPick,
  placeholder: ownPlaceholder,
}: {
  meta: Pick<ViewerMeta, "search" | "mapSlug" | "layers">;
  /** The author's own text for it (D-203). */
  placeholder?: string | undefined;
  getToken: () => string | undefined;
  fetchImpl: typeof fetch;
  onPick: (hit: SearchHit) => void;
}) {
  const id = useId();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const request = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  /** What a pick wrote: shown as people read it, which a search might not find. */
  const picked = useRef<string | null>(null);
  const latest = useRef({ getToken, fetchImpl, meta });
  latest.current = { getToken, fetchImpl, meta };

  useEffect(() => {
    const text = q.trim();
    const n = ++request.current;
    if (q === picked.current) {
      setStatus("done");
      return;
    }
    if (text.length < MIN_QUERY) {
      setHits([]);
      setStatus("idle");
      return;
    }
    const timer = setTimeout(async () => {
      const { meta: m, getToken: token, fetchImpl: f } = latest.current;
      setStatus("searching");
      const [features, places] = await Promise.allSettled([
        m.search.features && m.mapSlug ? searchFeatures(m.mapSlug, text, token(), f) : [],
        m.search.places ? searchPlaces(text, f) : [],
      ]);
      if (n !== request.current) return;
      const found: SearchHit[] = [
        ...(features.status === "fulfilled"
          ? features.value.map((hit) => ({ kind: "feature" as const, ...hit }))
          : []),
        ...(places.status === "fulfilled"
          ? places.value.map((hit) => ({ kind: "place" as const, ...hit }))
          : []),
      ];
      setHits(found);
      setActive(found.length > 0 ? 0 : -1);
      setStatus(
        found.length === 0 && (features.status === "rejected" || places.status === "rejected")
          ? "failed"
          : "done",
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [q]);

  const pick = (hit: SearchHit) => {
    setOpen(false);
    picked.current = hitText(meta, hit);
    setQ(picked.current);
    // The keyboard of a phone would cover the map.
    if (isTouch()) input.current?.blur();
    onPick(hit);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      if (hits.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + hits.length) % hits.length);
    } else if (event.key === "Enter") {
      const hit = hits[active];
      if (open && hit) {
        event.preventDefault();
        pick(hit);
      }
    } else if (event.key === "Escape") {
      if (open) setOpen(false);
      else {
        picked.current = null;
        setQ("");
      }
    }
  };

  const placeholder =
    ownPlaceholder ||
    (meta.search.features && meta.search.places
      ? "Search features and places"
      : meta.search.places
        ? "Search places"
        : "Search features");
  const showList = open && q.trim().length >= MIN_QUERY && status !== "idle";
  const listId = `${id}-results`;
  const list = useFloating(box, showList);

  return (
    <div className="mt-2 flex min-h-[calc(2rem+2px)] flex-col">
      <div
        ref={box}
        className="flex shrink-0 items-center gap-1.5 rounded-md border border-neutral-300 bg-surface px-2 has-[input:focus]:outline-2 has-[input:focus]:-outline-offset-1 has-[input:focus]:outline-primary-600"
      >
        <LuSearch className="size-4 shrink-0 text-neutral-500" aria-hidden />
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label={placeholder}
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && active >= 0 ? `${id}-hit-${active}` : undefined}
          placeholder={placeholder}
          value={q}
          onChange={(event) => {
            picked.current = null;
            setQ(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent py-1.5 text-sm text-neutral-900 outline-none placeholder:text-neutral-500 [&::-webkit-search-cancel-button]:hidden"
        />
        {q !== "" && (
          <button
            type="button"
            aria-label="Clear search"
            title="Clear search"
            // The focus stays in the box, or goes there.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              picked.current = null;
              setQ("");
              input.current?.focus();
            }}
            className="-mr-1 shrink-0 rounded-md p-1 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
          >
            <LuX className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      {showList && (
        <div
          ref={list}
          className="fixed inset-auto m-0 overflow-y-auto rounded-md border border-neutral-200 bg-surface p-0 text-neutral-900 shadow-lg"
        >
          {status === "searching" && hits.length === 0 ? (
            <p role="status" className="px-3 py-2 text-sm text-neutral-600">
              Searching…
            </p>
          ) : status === "failed" ? (
            <p role="status" className="px-3 py-2 text-sm text-neutral-600">
              The search did not answer. Try again.
            </p>
          ) : hits.length === 0 ? (
            <p role="status" className="px-3 py-2 text-sm text-neutral-600">
              Nothing found.
            </p>
          ) : null}
          <div id={listId} role="listbox" aria-label="Search results" hidden={hits.length === 0}>
            {hits.map((hit, index) => (
              <div
                key={
                  hit.kind === "feature"
                    ? `f:${hit.layerId}:${hit.featureId ?? hit.value}`
                    : `p:${hit.label}:${hit.point.join(",")}`
                }
                tabIndex={-1}
                id={`${id}-hit-${index}`}
                role="option"
                aria-selected={index === active}
                // Before the input's blur, so the pick is not lost.
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(hit);
                }}
                onMouseEnter={() => setActive(index)}
                className={`flex cursor-pointer items-start gap-2 px-3 py-1.5 text-sm ${
                  index === active ? "bg-primary-50" : ""
                }`}
              >
                {hit.kind === "place" ? (
                  <LuMapPin className="mt-0.5 size-3.5 shrink-0 text-neutral-500" aria-hidden />
                ) : (
                  <LuSearch className="mt-0.5 size-3.5 shrink-0 text-neutral-500" aria-hidden />
                )}
                <span className="min-w-0">
                  <span className="block truncate text-neutral-900">{hitText(meta, hit)}</span>
                  <span className="block truncate text-xs text-neutral-500">
                    {hit.kind === "feature"
                      ? `${hit.layerTitle} · ${fieldOf(meta, hit)?.label || hit.attribute}`
                      : "Place"}
                  </span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const toolButton =
  "flex size-[29px] items-center justify-center text-neutral-800 hover:bg-neutral-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600 aria-pressed:bg-primary-100 aria-pressed:text-primary-800 aria-disabled:opacity-50";

export function MapTools({
  mode,
  onMode,
  onPng,
  pngBusy,
  hasLegend,
  top,
}: {
  mode: MeasureMode | null;
  onMode: (mode: MeasureMode | null) => void;
  onPng: (withLegend: boolean) => void;
  pngBusy: boolean;
  /** A visible layer has a legend: ask whether the picture gets it. */
  hasLegend: boolean;
  /** Distance from the top, in pixels, below the other buttons. */
  top: number;
}) {
  const id = useId();
  const [asking, setAsking] = useState(false);
  const [withLegend, setWithLegend] = useState(true);
  const wrapper = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const open = asking && hasLegend;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) setAsking(false);
    };
    // Wherever the focus is, and before the measurement's own Escape.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setAsking(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const toggle = (next: MeasureMode) => {
    setAsking(false);
    onMode(mode === next ? null : next);
  };

  const close = () => {
    setAsking(false);
    button.current?.focus();
  };

  return (
    <div ref={wrapper} style={{ top }} className="absolute right-[10px] z-10">
      <div
        role="toolbar"
        aria-label="Map tools"
        className="flex flex-col divide-y divide-neutral-200 overflow-hidden karta-viewer-control"
      >
        <button
          type="button"
          aria-label="Measure distance"
          title="Measure distance"
          aria-pressed={mode === "distance"}
          onClick={() => toggle("distance")}
          className={toolButton}
        >
          <LuRuler className="size-4" aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Measure area"
          title="Measure area"
          aria-pressed={mode === "area"}
          onClick={() => toggle("area")}
          className={toolButton}
        >
          <LuSquareDashed className="size-4" aria-hidden />
        </button>
        <button
          ref={button}
          type="button"
          aria-label="Download PNG"
          title="Download PNG"
          // Not `disabled`, which would drop the focus that returns here.
          aria-disabled={pngBusy}
          {...(hasLegend
            ? { "aria-haspopup": "dialog", "aria-expanded": open, "aria-controls": id }
            : {})}
          onClick={() => {
            if (pngBusy) return;
            if (hasLegend) setAsking(!open);
            else onPng(false);
          }}
          className={toolButton}
        >
          <LuImageDown className="size-4" aria-hidden />
        </button>
      </div>
      {open && (
        <form
          id={id}
          role="dialog"
          aria-label="Download PNG"
          onSubmit={(event) => {
            event.preventDefault();
            close();
            onPng(withLegend);
          }}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (next && !wrapper.current?.contains(next)) setAsking(false);
          }}
          className="absolute right-[37px] bottom-0 w-48 rounded-lg border border-neutral-200 bg-surface p-3 text-sm text-neutral-900 shadow-md"
        >
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              // biome-ignore lint/a11y/noAutofocus: the choice was just opened from its button.
              autoFocus
              className="size-4 shrink-0 accent-primary-600"
              checked={withLegend}
              onChange={(event) => setWithLegend(event.target.checked)}
            />
            Include the legend
          </label>
          <button
            type="submit"
            className="mt-2.5 w-full rounded-md bg-primary-600 px-3 py-1.5 font-medium text-on-primary hover:bg-primary-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"
          >
            Download
          </button>
        </form>
      )}
    </div>
  );
}

export function MeasureReadout({
  mode,
  text,
  finished,
  onFinish,
  onClose,
}: {
  mode: MeasureMode;
  text: string | null;
  finished: boolean;
  /** Absent until there is enough to measure, and once finished. */
  onFinish: (() => void) | undefined;
  onClose: () => void;
}) {
  const touch = isTouch();
  return (
    <section
      aria-label={mode === "distance" ? "Distance" : "Area"}
      className="pointer-events-auto flex max-w-full items-center gap-3 rounded-lg border border-neutral-200 bg-surface px-3 py-2 text-sm text-neutral-900 shadow-md"
    >
      <div aria-live="polite">
        {text ? (
          <p className="font-medium">{text}</p>
        ) : (
          <p className="text-neutral-600">
            {`${touch ? "Tap" : "Click"} the map to start ${mode === "distance" ? "a line" : "an area"}.`}
          </p>
        )}
        <p className="text-xs text-neutral-500">
          {touch
            ? finished
              ? "Tap to start again."
              : "Each tap adds a point."
            : finished
              ? "Click to start again. Esc clears."
              : "Double-click or Enter to finish. Esc clears."}
        </p>
      </div>
      {onFinish && (
        <button
          type="button"
          onClick={onFinish}
          className="shrink-0 rounded-md bg-primary-600 px-3 py-1.5 font-medium text-on-primary hover:bg-primary-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"
        >
          Finish
        </button>
      )}
      <button
        type="button"
        aria-label="Stop measuring"
        title="Stop measuring"
        onClick={onClose}
        className="rounded-md p-1 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        <LuX className="size-4" aria-hidden />
      </button>
    </section>
  );
}
