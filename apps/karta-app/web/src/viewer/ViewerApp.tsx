/**
 * The shared map viewer at /m/{slug} (D-073): a full-screen map with the
 * map's title, description and layer switcher, for anyone with the link.
 *
 * - A public map's style is fetched anonymously. A key-shared link
 *   (`#key=…`) first exchanges the key for a map token (token.ts), which
 *   MapLibre then sends as a header to same-origin /ogc/ and /pub/ only.
 * - An unknown map, a private map without a key, and a refused key all show
 *   the same "not available" page.
 * - `?embed=1` (for an iframe) hides the description and compacts the header.
 * - Search, measuring and Download PNG (D-134 to D-136): ViewerTools.tsx.
 *
 * It imports nothing of the admin panel except the standalone transformRequest.
 */

import { type Choices, choiceRules, dataBlocks, filterTargets } from "@karta/job-types/map-data";
import { hasPage, type SavedView } from "@karta/job-types/map-page";
import { maxPitch } from "@karta/job-types/map-scene";
import type {
  GeoJSONSource,
  ErrorEvent as MapErrorEvent,
  Map as MapLibreMap,
  MapMouseEvent,
  PaddingOptions,
  Popup,
  StyleSpecification,
} from "maplibre-gl";
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { LuChevronDown, LuChevronUp, LuMaximize, LuX } from "react-icons/lu";
import { type PopupAttachments, popupAttachments } from "../attachments/popup.ts";
import { attachmentsPath, featureId, hitId } from "../attachments/popupFeature.ts";
import { fillText } from "../fields/fillText.ts";
import { MarkdownText } from "../fields/MarkdownText.tsx";
import { popupContent, popupHeading, popupText, startPopup } from "../fields/popup.ts";
import type { GetImage } from "../legend/icon.ts";
import type { Legend } from "../legend/types.ts";
import { takeFirstSize } from "../map/firstSize.ts";
import { redrawTerrain } from "../map/redrawTerrain.ts";
import { createTransformRequest } from "../map/transformRequest.ts";
import { useMapImages } from "../map/useMapImages.ts";
import { PageContext, type PageData } from "../page/context.ts";
import { askAt } from "../page/data/rows.ts";
import { fetchFont, usePhone, usePictures } from "../page/hooks.ts";
import { LayerSwitcher, SectionButton } from "../page/LayerSwitcher.tsx";
import { usePageLook } from "../page/usePageLook.ts";
import { downloadPng, pngFileName } from "./exportPng.ts";
import {
  beyondEdge,
  clickable,
  followPointer,
  HOVER_LAYERS,
  HOVER_SOURCE,
  hitAt,
} from "./interaction.ts";
import {
  choicesFromHash,
  hashWithChoices,
  hashWithKey,
  isKey,
  keyFromHash,
  parseViewerLocation,
} from "./location.ts";
import { type LngLat, type MeasureMode, measureGeoJson, measureText } from "./measure.ts";
import { endOpening, fontsAfter, openingShows, takeEarlyStyle } from "./opening.ts";
import { featureAttachments, featureProperties, hitTarget, type SearchHit } from "./search.ts";
import {
  fetchMapStyle,
  fitTarget,
  KARTA_PREFIX,
  layerLegend,
  layerList,
  readViewerMeta,
  type ViewerLayer,
  type ViewerMeta,
  visibilityChanges,
} from "./style.ts";
import { KeyRejectedError, type MapTokenSource, startMapToken } from "./token.ts";
import { MapTools, MeasureReadout, SearchBox } from "./ViewerTools.tsx";
import "./viewer.css";

// Only a map with a design needs them (D-203).
const parts = () => import("../page/parts.tsx");
const PageDock = lazy(() => parts().then((m) => ({ default: m.PageDock })));
const PageAnchors = lazy(() => parts().then((m) => ({ default: m.PageAnchors })));
const PageSheet = lazy(() => parts().then((m) => ({ default: m.PageSheet })));

type Gl = typeof import("./gl.ts");
// Asked for at once, and not waited for: the page shows before the map.
const loadGl = () => import("./gl.ts");
loadGl().catch(() => {});

/** The measurement's own source and layers, drawn above the map's (D-136). */
const MEASURE_SOURCE = "viewer-measure";
const MEASURE_LAYERS = [
  {
    id: "viewer-measure-fill",
    type: "fill",
    source: MEASURE_SOURCE,
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: { "fill-color": "#2563eb", "fill-opacity": 0.15 },
  },
  {
    id: "viewer-measure-line",
    type: "line",
    source: MEASURE_SOURCE,
    filter: ["in", ["geometry-type"], ["literal", ["LineString", "Polygon"]]],
    paint: { "line-color": "#2563eb", "line-width": 2.5, "line-dasharray": [2, 1] },
  },
  {
    id: "viewer-measure-points",
    type: "circle",
    source: MEASURE_SOURCE,
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-radius": 4,
      "circle-color": "#ffffff",
      "circle-stroke-color": "#2563eb",
      "circle-stroke-width": 2,
    },
  },
] as const;

/** This page's own, which every style of the map gets. */
const OWN_SOURCES = [HOVER_SOURCE, MEASURE_SOURCE];
const OWN_LAYERS = [...HOVER_LAYERS, ...MEASURE_LAYERS];

/** How far out a map starts that opens with a flight (D-206). */
const FLIGHT_ZOOMS = 4;
const lessMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

interface Measuring {
  mode: MeasureMode | null;
  points: LngLat[];
  finished: boolean;
}

/** A feature's popup, the same for a click and a search hit (D-159). */
function featurePopup(
  layer: ViewerLayer | undefined,
  title: string,
  properties: Record<string, unknown> | null,
  attachments: PopupAttachments | null,
): HTMLElement {
  const fields = layer?.fields ?? [];
  const text = layer?.interaction?.text;
  if (text?.trim()) {
    return popupText(fillText(text, properties, fields, true), attachments?.element);
  }
  const heading = popupHeading(title, layer?.popupTitle ?? null, properties, fields);
  return popupContent({ ...heading, properties, fields, extra: attachments?.element });
}

/** Where it opens: at the feature, or at the side of the map. */
const popupOptions = (layer: ViewerLayer | undefined, padding: () => PaddingOptions) =>
  layer?.interaction?.click === "side"
    ? { maxWidth: "none", className: "karta-viewer-popup-frame karta-popup-side" }
    : { maxWidth: "320px", className: "karta-viewer-popup-frame", padding: padding() };

/** On a phone the panel starts folded, so that the map is seen first. Tailwind's `sm`. */
const isNarrow = () => window.matchMedia?.("(max-width: 39.99rem)").matches ?? false;

/** The room the panel and the buttons take: a popup opens away from them. */
function popupPadding(panel: HTMLElement | null) {
  const room = { top: 0, bottom: 0, left: 0, right: 50 };
  if (!panel) return room;
  if (isNarrow()) room.top = panel.offsetTop + panel.offsetHeight;
  else room.left = panel.offsetLeft + panel.offsetWidth;
  return room;
}

/**
 * On a phone a popup can be wider than the map on its side of the click, and lose its
 * title or its close button at the edge: the map moves until all of it shows.
 */
function showWhole(map: MapLibreMap, content: HTMLElement) {
  const box = content.closest(".maplibregl-popup:not(.karta-popup-side) > *");
  if (!box || !isNarrow()) return;
  const x = beyondEdge(box.getBoundingClientRect(), map.getContainer().getBoundingClientRect());
  if (x !== 0) map.panBy([x, 0], { duration: lessMotion() ? 0 : 300 });
}

/** The same for a designed page: the room that panels with a background take at the edges. */
function pagePadding(area: HTMLElement) {
  const room = { top: 0, bottom: 0, left: 0, right: 0 };
  const map = area.getBoundingClientRect();
  for (const panel of area.querySelectorAll(".karta-panel:not(.karta-panel-plain)")) {
    const box = panel.getBoundingClientRect();
    const place = panel.parentElement?.dataset.place ?? "";
    if (place.endsWith("left")) room.left = Math.max(room.left, box.right - map.left);
    else if (place.endsWith("right")) room.right = Math.max(room.right, map.right - box.left);
    else if (place === "top") room.top = Math.max(room.top, box.bottom - map.top);
    else if (place === "bottom") room.bottom = Math.max(room.bottom, map.bottom - box.top);
  }
  // Without room for a popup between them, it may lie over them.
  if (map.width - room.left - room.right < 340) room.left = room.right = 0;
  if (map.height - room.top - room.bottom < 200) room.top = room.bottom = 0;
  return room;
}

/** The choices that the page's filters still offer: the server refuses any other. */
function fittingChoices({ design, filterFields }: ViewerMeta, choices: Choices): Choices {
  const blocks = new Map(dataBlocks(design).map((block) => [block.id, block]));
  return Object.fromEntries(
    Object.entries(choices).filter(([id, choice]) => {
      const targets = blocks.has(id) ? filterTargets(blocks.get(id) as never) : [];
      return (
        targets.length > 0 &&
        targets.every(({ layer }) => {
          const attributes = filterFields[layer]?.attributes ?? [];
          return (
            choiceRules(design, { [id]: choice }, { id: layer, attributes }).unfit.length === 0
          );
        })
      );
    }),
  );
}

/** Beside the parts of a designed page: it is there when they are, and before they are painted. */
function Arrived() {
  useLayoutEffect(endOpening, []);
  return null;
}

/** After a tile 401, a new token is fetched at most this often. */
const TILE_REFRESH_INTERVAL_MS = 30_000;

type Phase =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; style: StyleSpecification; meta: ViewerMeta };

export interface ViewerAppProps {
  /** Defaults to window.location; only pathname, search and hash are read. */
  location?: { pathname: string; search: string; hash: string };
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

export function ViewerApp({ location, fetch: fetchProp }: ViewerAppProps) {
  const [where] = useState(() => parseViewerLocation(location ?? window.location));
  const fetchImpl = useMemo<typeof fetch>(
    () => fetchProp ?? ((input, init) => fetch(input, init)),
    [fetchProp],
  );
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const tokenRef = useRef<MapTokenSource | null>(null);

  useEffect(() => {
    void attempt;
    const { slug, key } = where;
    if (slug === null || (key !== null && !isKey(key))) {
      setPhase({ kind: "unavailable" });
      return;
    }
    let cancelled = false;
    setPhase({ kind: "loading" });
    const start = (credential: string | null) =>
      startMapToken(credential, {
        fetch: fetchImpl,
        onRejected: () => {
          if (!cancelled) setPhase({ kind: "unavailable" });
        },
      });
    let source = key ? start(key) : null;
    tokenRef.current = source;

    (async () => {
      let token: string | undefined;
      if (source) {
        try {
          token = await source.ready;
        } catch (error) {
          if (cancelled) return;
          setPhase(
            error instanceof KeyRejectedError
              ? { kind: "unavailable" }
              : { kind: "failed", message: "The map could not be opened. Try again later." },
          );
          return;
        }
      }
      const early = fetchProp || key ? undefined : takeEarlyStyle();
      let result = await fetchMapStyle(slug, token, early ? () => early : fetchImpl);
      if (cancelled) return;
      // A private map without a key may be shared with the signed-in user's team
      // (D-133): try again with a token for their session. Without one, it stays
      // unavailable, exactly as before.
      if (result.kind === "unavailable" && !key) {
        const session = start(null);
        try {
          token = await session.ready;
        } catch {
          session.stop();
          if (!cancelled) setPhase({ kind: "unavailable" });
          return;
        }
        if (cancelled) {
          session.stop();
          return;
        }
        source = session;
        tokenRef.current = session;
        result = await fetchMapStyle(slug, token, fetchImpl);
        if (cancelled) return;
      }
      if (result.kind === "ok") {
        setPhase({ kind: "ready", style: result.style, meta: readViewerMeta(result.style) });
      } else if (result.kind === "unavailable") {
        setPhase({ kind: "unavailable" });
      } else {
        setPhase({ kind: "failed", message: result.message });
      }
    })();

    return () => {
      cancelled = true;
      source?.stop();
      if (tokenRef.current === source) tokenRef.current = null;
    };
  }, [where, fetchImpl, fetchProp, attempt]);

  useEffect(() => {
    if (phase.kind === "ready") document.title = phase.meta.title;
    else if (phase.kind === "unavailable") document.title = "Map not available";
    else if (phase.kind === "failed") document.title = "Map not loaded";
  }, [phase]);

  const opened = phase.kind !== "loading";
  const designed = phase.kind === "ready" && hasPage(phase.meta.design);
  // The title that came with the page stays until there is something in its place. A
  // designed page has nothing before its parts, so there they end it (Arrived).
  useLayoutEffect(() => {
    if (!opened) return;
    if (!designed) return endOpening();
    parts().catch(endOpening);
  }, [opened, designed]);

  if (phase.kind === "unavailable") return <NotAvailable />;
  if (phase.kind === "failed") {
    return (
      <main className="flex h-full items-center justify-center p-6 text-neutral-900">
        <div role="alert" className="max-w-md text-center">
          <h1 className="text-lg font-semibold">The map could not be loaded</h1>
          <p className="mt-2 text-sm text-neutral-600">{phase.message}</p>
          <button
            type="button"
            className="mt-4 rounded-md border border-neutral-300 bg-surface px-3 py-1.5 text-sm font-medium hover:bg-neutral-50 focus-visible:outline-2 focus-visible:outline-primary-600"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Try again
          </button>
        </div>
      </main>
    );
  }
  if (phase.kind === "loading") {
    if (openingShows()) return null;
    return (
      <main className="flex h-full items-center justify-center">
        <p role="status" className="text-sm text-neutral-600">
          Loading map…
        </p>
      </main>
    );
  }
  /** The visitor chose another basemap (D-203): the same map with it. */
  const showBasemap = async (id: string) => {
    if (where.slug === null) return false;
    const token = tokenRef.current?.current();
    const result = await fetchMapStyle(where.slug, token, fetchImpl, id);
    if (result.kind !== "ok") return false;
    setPhase({ kind: "ready", style: result.style, meta: readViewerMeta(result.style) });
    return true;
  };
  return (
    <WithNote note={phase.meta.note}>
      <ViewerMap
        style={phase.style}
        meta={phase.meta}
        embed={where.embed}
        onBasemap={showBasemap}
        fetchImpl={fetchImpl}
        getToken={() => tokenRef.current?.current()}
        refreshToken={tokenRef.current ? () => tokenRef.current?.refresh() : undefined}
      />
    </WithNote>
  );
}

/**
 * The operator's words about whose map this is (D-208), beside the page: its author's
 * CSS doesn't reach them, and `contain` keeps the page from being drawn over them.
 */
function WithNote({ note, children }: { note: string | null; children: ReactNode }) {
  if (note === null) return children;
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 [contain:strict]">{children}</div>
      <aside
        aria-label="About this map"
        className="shrink-0 border-t border-neutral-200 bg-surface px-3 py-1 text-center text-xs text-neutral-700"
      >
        {note}
      </aside>
    </div>
  );
}

/** The same page for every reason a map cannot be shown, so private maps do not leak. */
export function NotAvailable() {
  return (
    <main className="flex h-full items-center justify-center p-6 text-neutral-900">
      <div className="max-w-md text-center">
        <h1 className="text-lg font-semibold">This map is not available</h1>
        <p className="mt-2 text-sm text-neutral-600">
          The link may be wrong or no longer work, or the map is not shared.
        </p>
      </div>
    </main>
  );
}

/**
 * The page itself: the map and all that lies over it. Another `style` is taken
 * over in place, where the visitor is on the map (the preview, D-207).
 */
export function ViewerMap({
  style,
  meta,
  embed,
  rowsAt,
  fetchImpl,
  getToken,
  refreshToken,
  onBasemap,
  onMap,
}: {
  style: StyleSpecification;
  meta: ViewerMeta;
  embed: boolean;
  /** Where numbers and charts are asked for (D-211); by default of the saved map. */
  rowsAt?: string | undefined;
  fetchImpl: typeof fetch;
  getToken: () => string | undefined;
  /** Set for a key-shared link; undefined for a public map. */
  refreshToken: (() => Promise<string> | undefined) | undefined;
  /** Draws the map with another basemap; false when that failed. */
  onBasemap: (id: string) => Promise<boolean>;
  /** Gets the map, and null when it goes. Must be stable. */
  onMap?: ((map: MapLibreMap | null) => void) | undefined;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  /** How many styles have loaded: 0 until the first. */
  const [styleLoads, setStyleLoads] = useState(0);
  const styleReady = styleLoads > 0;
  const [gl, setGl] = useState<Gl | null>(null);
  /** Why there is no map, for the visitor. */
  const [noMap, setNoMap] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    loadGl().then(
      (loaded) => {
        if (!gone) setGl(loaded);
      },
      () => {
        if (!gone) setNoMap("The map could not be loaded. Load the page again.");
      },
    );
    return () => {
      gone = true;
    };
  }, []);
  const [visible, setVisible] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(meta.layers.map((layer) => [layer.layerId, layer.visible])),
  );
  // A layer that is new, or that the draft now shows or hides, starts as the draft says.
  const [seenLayers, setSeenLayers] = useState(meta.layers);
  if (seenLayers !== meta.layers) {
    setSeenLayers(meta.layers);
    const before = new Map(seenLayers.map((layer) => [layer.layerId, layer.visible]));
    const changed = meta.layers.filter((l) => before.get(l.layerId) !== l.visible);
    if (changed.length > 0) {
      setVisible((now) => ({
        ...now,
        ...Object.fromEntries(changed.map((l) => [l.layerId, l.visible])),
      }));
    }
  }
  const fit = useMemo(() => fitTarget(style), [style]);
  const legends = useMemo(
    () => new Map(meta.layers.map((layer) => [layer.layerId, layerLegend(style, layer)])),
    [style, meta.layers],
  );
  const [drawnMap, setDrawnMap] = useState<MapLibreMap | null>(null);
  const getImage = useMapImages(drawnMap);
  const popupRef = useRef<Popup | null>(null);
  // The measurement, read by the map's handlers; `readout` is what the panel shows.
  const measuring = useRef<Measuring>({ mode: null, points: [], finished: false });
  const [picks, setPicks] = useState(0);
  const [measureMode, setMeasureMode] = useState<MeasureMode | null>(null);
  const [readout, setReadout] = useState<{
    text: string | null;
    finished: boolean;
    enough: boolean;
  }>({
    text: null,
    finished: false,
    enough: false,
  });
  const [pngBusy, setPngBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Read by the map's handlers, which are bound once.
  const latest = useRef({ meta, getToken, refreshToken });
  latest.current = { meta, getToken, refreshToken };
  const [firstStyle] = useState(style);
  const drawnStyle = useRef(style);

  // Counts what was picked, a click or a hit: a hit whose answer comes late opens nothing.
  const picked = useRef(0);

  /** The photos and files of a feature in its popup; null where there are none to ask for. */
  const attachmentsFor = (layer: ViewerLayer | undefined, id: string | null) => {
    const mapSlug = latest.current.meta.mapSlug;
    if (!layer?.attachments || id === null || !mapSlug) return null;
    const url = attachmentsPath(
      `/pub/maps/${encodeURIComponent(mapSlug)}/layers/${encodeURIComponent(layer.slug)}`,
      id,
      layer.attachments,
    );
    return popupAttachments((signal) =>
      featureAttachments(url, latest.current.getToken(), signal, fetchImpl),
    );
  };

  const design = hasPage(meta.design) ? meta.design : null;
  const roomRef = useRef(() => popupPadding(null));
  roomRef.current = () =>
    design && areaRef.current ? pagePadding(areaRef.current) : popupPadding(panelRef.current);

  const attachmentsRef = useRef(attachmentsFor);
  attachmentsRef.current = attachmentsFor;

  /** Draws the measurement, with the pointer as a trailing point while it is open. */
  // Stable: it reads the measurement from its ref.
  const drawMeasure = useCallback((map: MapLibreMap, hover?: LngLat) => {
    const { mode, points, finished } = measuring.current;
    const shown = mode && hover && !finished && points.length > 0 ? [...points, hover] : points;
    const source = map.getSource(MEASURE_SOURCE) as GeoJSONSource | undefined;
    source?.setData(measureGeoJson(mode ?? "distance", mode ? shown : []));
    setReadout({
      text: mode ? measureText(mode, shown) : null,
      finished,
      // The points alone, without the pointer.
      enough: !finished && points.length >= (mode === "area" ? 3 : 2),
    });
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !gl) return;
    let map: MapLibreMap;
    try {
      map = new gl.Map({
        container,
        style: firstStyle,
        transformRequest: createTransformRequest(() => latest.current.getToken()),
        attributionControl: false,
        // Before the opening view, which can be that much tilted.
        maxPitch: maxPitch(latest.current.meta.design?.scene),
      });
    } catch {
      setNoMap("This browser cannot show maps (WebGL unavailable).");
      return;
    }
    let disposed = false;
    let lastTileRefresh = 0;
    mapRef.current = map;
    drawnStyle.current = firstStyle;
    setDrawnMap(map);
    onMap?.(map);
    const stopSize = takeFirstSize(map);
    const stopFonts = fontsAfter(map);
    map.addControl(new gl.AttributionControl({ compact: true }), "bottom-right");

    map.on("style.load", () => {
      if (disposed) return;
      // A style taken over later brings them along.
      if (!map.getSource(MEASURE_SOURCE)) {
        for (const id of OWN_SOURCES) {
          map.addSource(id, {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });
        }
        for (const layer of OWN_LAYERS) {
          map.addLayer(layer as unknown as Parameters<MapLibreMap["addLayer"]>[0]);
        }
      }
      setStyleLoads((count) => count + 1);
    });

    map.on("click", (event: MapMouseEvent) => {
      const m = measuring.current;
      if (m.mode) {
        const point: LngLat = [event.lngLat.lng, event.lngLat.lat];
        if (m.finished) measuring.current = { mode: m.mode, points: [point], finished: false };
        else m.points = [...m.points, point];
        drawMeasure(map);
        return;
      }
      picked.current += 1;
      popupRef.current?.remove();
      popupRef.current = null;
      const hit = hitAt(map, event.point, latest.current.meta.layers, clickable);
      if (!hit) return;
      const { feature, layer } = hit;
      const attachments = attachmentsRef.current(layer, featureId(layer?.attachments, feature));
      const content = featurePopup(
        layer,
        layer?.title ?? "Feature",
        feature.properties,
        attachments,
      );
      popupRef.current = new gl.Popup(popupOptions(layer, roomRef.current))
        .setLngLat(event.lngLat)
        .setDOMContent(content)
        .addTo(map);
      startPopup(content, popupRef.current);
      showWhole(map, content);
      attachments?.start(popupRef.current);
    });

    map.on("dblclick", (event: MapMouseEvent) => {
      const m = measuring.current;
      if (!m.mode) return;
      // Ends the measurement instead of zooming in. The double-click's own
      // clicks added the same point twice: drop the repeat.
      event.preventDefault();
      const [a, b] = m.points.slice(-2);
      if (a && b && a[0] === b[0] && a[1] === b[1]) m.points = m.points.slice(0, -1);
      m.finished = true;
      drawMeasure(map);
    });

    map.on("mousemove", (event: MapMouseEvent) => {
      const m = measuring.current;
      if (m.mode && !m.finished && m.points.length > 0) {
        drawMeasure(map, [event.lngLat.lng, event.lngLat.lat]);
      }
    });

    const stopPointer = followPointer(
      gl.Popup,
      map,
      () => latest.current.meta.layers,
      () => measuring.current.mode !== null,
    );

    // An expired token (a laptop woke up, say): fetch a new one and reload our tiles.
    map.on("error", (event: MapErrorEvent) => {
      const sourceId = (event as { sourceId?: string }).sourceId;
      const status = (event.error as { status?: number } | undefined)?.status;
      const refresh = latest.current.refreshToken;
      if (!refresh || status !== 401 || !sourceId?.startsWith(KARTA_PREFIX)) return;
      const now = Date.now();
      if (now - lastTileRefresh < TILE_REFRESH_INTERVAL_MS) return;
      lastTileRefresh = now;
      Promise.resolve(refresh())
        .then(() => {
          if (disposed) return;
          for (const id of Object.keys(map.getStyle()?.sources ?? {})) {
            if (!id.startsWith(KARTA_PREFIX)) continue;
            const source = map.getSource(id) as
              | { tiles?: string[]; setTiles?: (tiles: string[]) => unknown }
              | undefined;
            if (source?.tiles && source.setTiles) source.setTiles([...source.tiles]);
          }
        })
        .catch(() => {
          // A refused key shows the "not available" page; anything else retries later.
        });
    });

    return () => {
      disposed = true;
      stopSize();
      stopFonts();
      stopPointer();
      mapRef.current = null;
      setDrawnMap(null);
      onMap?.(null);
      map.remove();
    };
  }, [gl, firstStyle, drawMeasure, onMap]);

  // Another style: only what differs is changed, and the measurement stays.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || drawnStyle.current === style) return;
    drawnStyle.current = style;
    popupRef.current?.remove();
    popupRef.current = null;
    map.setStyle(style, {
      diff: true,
      transformStyle: (previous, next) => {
        if (!previous?.sources[MEASURE_SOURCE]) return next;
        const own = OWN_SOURCES.flatMap((id) => {
          const source = previous.sources[id];
          return source ? [[id, source] as const] : [];
        });
        return {
          ...next,
          sources: { ...next.sources, ...Object.fromEntries(own) },
          layers: [
            ...next.layers,
            ...previous.layers.filter(
              (item) => "source" in item && OWN_SOURCES.includes(item.source as string),
            ),
          ],
        };
      },
    });
    redrawTerrain(map);
  }, [style]);

  // Measuring: a crosshair, Enter finishes, Escape clears; leaving the mode clears.
  useEffect(() => {
    const map = mapRef.current;
    measuring.current = { mode: measureMode, points: [], finished: false };
    if (!map) return;
    popupRef.current?.remove();
    popupRef.current = null;
    map.getCanvas().style.cursor = measureMode ? "crosshair" : "";
    if (styleReady) drawMeasure(map);
    if (!measureMode) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      const m = measuring.current;
      if (event.key === "Escape") {
        measuring.current = { mode: m.mode, points: [], finished: false };
        drawMeasure(map);
      } else if (event.key === "Enter" && m.points.length > 0 && !m.finished) {
        m.finished = true;
        drawMeasure(map);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [measureMode, styleReady, drawMeasure]);

  /** Flies to a search hit and opens its popup, with the feature's properties when they can be read. */
  const showHit = async (hit: SearchHit) => {
    const map = mapRef.current;
    const target = hitTarget(hit);
    if (!map || !target) return;
    setMeasureMode(null);
    const [w, s, e, n] = target.bbox;
    if (w === e && s === n) map.flyTo({ center: target.point, zoom: Math.max(map.getZoom(), 16) });
    else map.fitBounds(target.bbox, { padding: 60, maxZoom: 17 });
    const mine = ++picked.current;
    popupRef.current?.remove();
    popupRef.current = null;
    let content: HTMLElement;
    let layer: ViewerLayer | undefined;
    let attachments: PopupAttachments | null = null;
    if (hit.kind === "place") {
      content = document.createElement("p");
      content.className = "karta-popup-title";
      content.textContent = hit.label;
    } else {
      const slug = latest.current.meta.mapSlug;
      const properties = slug
        ? await featureProperties(hit, slug, latest.current.getToken(), fetchImpl)
        : null;
      layer = latest.current.meta.layers.find((item) => item.layerId === hit.layerId);
      attachments = attachmentsFor(layer, hitId(hit.featureId));
      content = featurePopup(
        layer,
        hit.layerTitle,
        properties ?? { [hit.attribute]: hit.value },
        attachments,
      );
    }
    if (!gl || mapRef.current !== map || mine !== picked.current) return;
    popupRef.current = new gl.Popup(popupOptions(layer, roomRef.current))
      .setLngLat(target.point)
      .setDOMContent(content)
      .addTo(map);
    startPopup(content, popupRef.current);
    attachments?.start(popupRef.current);
  };

  /** The visible layers with a legend, in the list's order: the top one first. */
  const legendItems = [...meta.layers].reverse().flatMap((layer) => {
    const legend = visible[layer.layerId] !== false && legends.get(layer.layerId);
    return legend ? [{ title: layer.title, legend }] : [];
  });

  const savePng = async (withLegend: boolean) => {
    const map = mapRef.current;
    if (!map) return;
    setPngBusy(true);
    setNotice(null);
    try {
      await downloadPng(
        map,
        meta.title,
        pngFileName(meta.mapSlug ?? meta.title),
        withLegend ? legendItems : [],
        meta.design?.scene?.background,
      );
    } catch {
      setNotice("The image could not be made. Make the window smaller, or try another browser.");
    } finally {
      setPngBusy(false);
    }
  };

  // The switcher's state, applied whenever it changes and once the style is in.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || styleLoads === 0) return;
    // A style layer its style leaves out stays out, as in the legend.
    const off = new Set(
      style.layers.filter((item) => item.layout?.visibility === "none").map((item) => item.id),
    );
    for (const layer of meta.layers) {
      for (const change of visibilityChanges(layer, visible[layer.layerId] !== false)) {
        if (layer.visible && off.has(change.id)) continue;
        if (map.getLayer(change.id)) map.setLayoutProperty(change.id, "visibility", change.value);
      }
    }
  }, [visible, styleLoads, meta.layers, style]);

  // What the visitor chose in the page's filters (D-213). The address keeps it, but
  // not of a preview, which has another map every time.
  const [choices, setChoices] = useState<Choices>(() =>
    rowsAt ? {} : choicesFromHash(window.location.hash),
  );
  /** Without those whose filter is gone, or offers no such value any more. */
  const [chosen, setChosen] = useState(choices);
  const fitting = useMemo(() => fittingChoices(meta, choices), [meta, choices]);
  if (JSON.stringify(fitting) !== JSON.stringify(chosen)) setChosen(fitting);
  const filtered = Object.keys(chosen).length > 0;
  useEffect(() => {
    if (rowsAt) return;
    const hash = hashWithChoices(window.location.hash, chosen);
    if (hash === window.location.hash) return;
    const { pathname, search } = window.location;
    window.history.replaceState(window.history.state, "", `${pathname}${search}${hash}`);
  }, [chosen, rowsAt]);
  // A link to this same map with other filters, or the way back from it: the page stays.
  useEffect(() => {
    if (rowsAt) return;
    const onHash = (event: HashChangeEvent) => {
      const { pathname, search, hash } = window.location;
      // Such a link knows no key, and a reload still needs it.
      const kept = hashWithKey(hash, keyFromHash(new URL(event.oldURL).hash));
      if (kept !== hash) {
        window.history.replaceState(window.history.state, "", `${pathname}${search}${kept}`);
      }
      setChoices(choicesFromHash(kept));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [rowsAt]);
  const wasFiltered = useRef(false);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || styleLoads === 0 || !(filtered || wasFiltered.current)) return;
    let gone = false;
    void import("../page/data/filterMap.ts").then(({ filterMap }) => {
      if (gone || mapRef.current !== map) return;
      wasFiltered.current = filtered;
      popupRef.current?.remove();
      popupRef.current = null;
      filterMap(map, style, meta.layers, meta.design, chosen, meta.filterFields);
    });
    return () => {
      gone = true;
    };
  }, [chosen, filtered, styleLoads, style, meta]);
  const rowsBase =
    rowsAt ?? (meta.mapSlug ? `/pub/maps/${encodeURIComponent(meta.mapSlug)}/data/` : null);
  /** Another draft can mean other rows, also where its blocks are the same. */
  const rowsOf = rowsAt ? meta : null;
  const ask = useMemo(() => {
    void rowsOf;
    return rowsBase === null ? null : askAt(rowsBase, () => latest.current.getToken(), fetchImpl);
  }, [rowsBase, rowsOf, fetchImpl]);
  const choose = useCallback(
    (id: string, choice: Choices[string] | null) =>
      setChoices(({ [id]: _, ...rest }) => (choice ? { ...rest, [id]: choice } : rest)),
    [],
  );

  const fitMap = () => {
    const map = mapRef.current;
    if (!map || !fit) return;
    if (fit.kind === "camera") {
      map.easeTo({ center: fit.center, zoom: fit.zoom, bearing: fit.bearing, pitch: fit.pitch });
    } else {
      map.fitBounds(fit.bounds, { padding: 40, maxZoom: 14 });
    }
  };

  /** Whether this page shows a draft: then the author says where the map is. */
  const isPreview = onMap !== undefined;
  const { flight, limits } = meta.design ?? {};
  const pitch = maxPitch(meta.design?.scene);
  useEffect(() => {
    drawnMap?.setMaxPitch(pitch);
  }, [drawnMap, pitch]);
  const minZoom = limits?.minZoom ?? null;
  const maxZoom = limits?.maxZoom ?? null;
  /** As text: each style brings an array of its own. */
  const area = limits?.area ? JSON.stringify(limits.area) : null;
  // Where visitors may go (D-206).
  useEffect(() => {
    if (!drawnMap) return;
    drawnMap.setMinZoom(minZoom);
    drawnMap.setMaxZoom(maxZoom);
    drawnMap.setMaxBounds(area && JSON.parse(area));
  }, [drawnMap, minZoom, maxZoom, area]);
  // Once, when the map is there.
  const flown = useRef(false);
  useEffect(() => {
    if (!drawnMap || !styleReady || flown.current) return;
    flown.current = true;
    if (!flight || isPreview || fit?.kind !== "camera" || lessMotion()) return;
    const { center, zoom, bearing, pitch } = fit;
    drawnMap.jumpTo({ center, zoom: Math.max(zoom - FLIGHT_ZOOMS, 0), bearing: 0, pitch: 0 });
    drawnMap.flyTo({ center, zoom, bearing, pitch, duration: 3500 });
  }, [drawnMap, styleReady, flight, isPreview, fit]);

  /** The saved view the visitor went to, until they move the map themselves. */
  const [atView, setAtView] = useState<string | null>(null);
  useEffect(() => {
    if (!drawnMap || atView === null) return;
    const left = (event: { originalEvent?: unknown }) => event.originalEvent && setAtView(null);
    drawnMap.on("movestart", left);
    return () => {
      drawnMap.off("movestart", left);
    };
  }, [drawnMap, atView]);
  const goToView = ({ id, center, zoom, bearing = 0, pitch = 0, layers }: SavedView) => {
    if (!drawnMap) return;
    popupRef.current?.remove();
    popupRef.current = null;
    if (layers) {
      setVisible(
        Object.fromEntries(meta.layers.map((l) => [l.layerId, layers.includes(l.layerId)])),
      );
    }
    drawnMap.flyTo({ center, zoom, bearing, pitch });
    setAtView(id);
  };

  const toggle = (layers: readonly ViewerLayer[], next: boolean) =>
    setVisible((current) => ({
      ...current,
      ...Object.fromEntries(layers.map((layer) => [layer.layerId, next])),
    }));
  const search =
    meta.search.features || meta.search.places
      ? (placeholder?: string) => (
          <SearchBox
            meta={meta}
            placeholder={placeholder}
            getToken={() => latest.current.getToken()}
            fetchImpl={fetchImpl}
            onPick={(hit) => {
              // Folded before the popup looks for its room.
              flushSync(() => setPicks((count) => count + 1));
              void showHit(hit);
            }}
          />
        )
      : null;
  const phone = usePhone(rootRef);
  const picture = usePictures(meta.images, getToken, fetchImpl);
  const page: PageData | null = design && {
    design,
    screen: { phone, embed },
    rows: { ask, choices: chosen, onChoose: choose },
    title: meta.title,
    description: meta.description,
    layers: meta.layers,
    groups: meta.groups,
    legends,
    getImage,
    visible,
    onToggle: toggle,
    search,
    basemaps: meta.basemaps,
    basemap: meta.basemap,
    onBasemap: (id) =>
      void onBasemap(id).then((done) => {
        if (!done) setNotice("This basemap could not be loaded. Try again in a moment.");
      }),
    picture,
    map: drawnMap,
    onFit: fit && fitMap,
    onView: (id) => {
      const view = design.views?.find((item) => item.id === id);
      if (view) goToView(view);
    },
    view: atView,
    measure: measureMode,
    onMeasure: setMeasureMode,
    onDownload: (withLegend) => void savePng(withLegend),
    downloading: pngBusy,
    onNotice: setNotice,
  };
  // A designed page has a block for them.
  const usual = design === null;
  useEffect(() => {
    if (!drawnMap || !gl || !usual) return;
    const control = new gl.NavigationControl();
    drawnMap.addControl(control, "top-right");
    return () => {
      // The map may be gone already, and its controls with it.
      if (mapRef.current === drawnMap) drawnMap.removeControl(control);
    };
  }, [gl, drawnMap, usual]);
  const look = usePageLook(
    meta.design,
    (id) => fetchFont(meta.images ?? "", id, getToken(), fetchImpl),
    picture,
  );
  const slot = (content: ReactNode) =>
    page && (
      <Suspense>
        {content}
        <Arrived />
      </Suspense>
    );

  return (
    <PageContext value={page}>
      {/* The same tree with and without a design, so that the map stays when one comes. */}
      <div className="karta-frame h-full w-full">
        <div
          ref={rootRef}
          className="karta-page relative flex h-full w-full flex-col overflow-hidden"
          data-screen={phone ? "phone" : "desktop"}
          data-embed={embed || undefined}
          style={look}
        >
          {slot(<PageDock side="dock-top" />)}
          <div className="flex min-h-0 flex-1">
            {slot(<PageDock side="dock-left" />)}
            <div ref={areaRef} className="karta-map relative min-w-0 flex-1 [container-type:size]">
              <section aria-label={`Map: ${meta.title}`} className="absolute inset-0">
                <div ref={containerRef} className="h-full w-full" />
              </section>
              {slot(<PageAnchors />)}
              {!page && (
                <ViewerHeader
                  panelRef={panelRef}
                  meta={meta}
                  embed={embed}
                  picks={picks}
                  visible={visible}
                  legends={legends}
                  getImage={getImage}
                  onToggle={toggle}
                  search={search?.() ?? null}
                />
              )}
              {!page && fit && (
                <button
                  type="button"
                  onClick={fitMap}
                  aria-label="Fit the map"
                  title="Fit the map"
                  className="absolute top-[107px] right-[10px] z-10 flex size-[29px] items-center justify-center karta-viewer-control text-neutral-800 hover:bg-neutral-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600"
                >
                  <LuMaximize className="size-4" aria-hidden />
                </button>
              )}
              {!page && !noMap && (
                <MapTools
                  mode={measureMode}
                  onMode={setMeasureMode}
                  onPng={(withLegend) => void savePng(withLegend)}
                  hasLegend={legendItems.length > 0}
                  pngBusy={pngBusy}
                  top={fit ? 146 : 107}
                />
              )}
              {/* Above the attribution, one over the other when both show. */}
              <div className="pointer-events-none absolute inset-x-2.5 bottom-12 z-10 flex flex-col items-center gap-2">
                {notice && (
                  <div
                    role="alert"
                    className="pointer-events-auto flex max-w-sm items-start gap-3 rounded-lg border border-neutral-200 bg-surface px-3 py-2 text-sm text-neutral-900 shadow-md"
                  >
                    <p>{notice}</p>
                    <button
                      type="button"
                      aria-label="Dismiss"
                      title="Dismiss"
                      onClick={() => setNotice(null)}
                      className="-mr-1 rounded-md p-1 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
                    >
                      <LuX className="size-4" aria-hidden />
                    </button>
                  </div>
                )}
                {filtered && (
                  <div
                    role="status"
                    className="karta-filtered pointer-events-auto flex items-center gap-2 rounded-lg border border-neutral-200 bg-surface py-1 pr-1.5 pl-3 text-sm text-neutral-900 shadow-md"
                  >
                    <span>The map is filtered</span>
                    <button
                      type="button"
                      onClick={() => setChoices({})}
                      className="rounded-md px-2 py-0.5 font-medium text-link hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-primary-600"
                    >
                      Clear filters
                    </button>
                  </div>
                )}
                {measureMode && (
                  <MeasureReadout
                    mode={measureMode}
                    text={readout.text}
                    finished={readout.finished}
                    onFinish={
                      readout.enough
                        ? () => {
                            measuring.current.finished = true;
                            if (mapRef.current) drawMeasure(mapRef.current);
                          }
                        : undefined
                    }
                    onClose={() => setMeasureMode(null)}
                  />
                )}
              </div>
              {noMap && (
                <p
                  role="alert"
                  className="absolute inset-x-4 bottom-8 z-10 mx-auto max-w-sm rounded-lg border border-neutral-200 bg-surface p-3 text-center text-sm shadow-md"
                >
                  {noMap}
                </p>
              )}
            </div>
            {slot(<PageDock side="dock-right" />)}
          </div>
          {slot(<PageDock side="dock-bottom" />)}
          {phone && slot(<PageSheet />)}
        </div>
      </div>
    </PageContext>
  );
}

function ViewerHeader({
  panelRef,
  meta,
  embed,
  picks,
  visible,
  legends,
  getImage,
  onToggle,
  search,
}: {
  panelRef: RefObject<HTMLElement | null>;
  meta: ViewerMeta;
  embed: boolean;
  /** How many search results were picked: on a phone each folds the panel. */
  picks: number;
  visible: Record<string, boolean>;
  legends: ReadonlyMap<string, Legend | null>;
  getImage: GetImage;
  onToggle: (layers: readonly ViewerLayer[], visible: boolean) => void;
  /** The search box, under the title; null when the map offers no search. */
  search: ReactNode;
}) {
  const id = useId();
  const [descriptionOpen, setDescriptionOpen] = useState(() => !isNarrow());
  const [layersOpen, setLayersOpen] = useState(() => !embed && !isNarrow());
  const [seenPicks, setSeenPicks] = useState(picks);
  if (seenPicks !== picks) {
    setSeenPicks(picks);
    if (isNarrow()) {
      setDescriptionOpen(false);
      setLayersOpen(false);
    }
  }
  const showDescription = !embed && meta.description !== null;
  const list = useMemo(() => layerList(meta), [meta]);

  return (
    <header
      ref={panelRef}
      className={
        "absolute top-2.5 left-2.5 z-10 flex max-h-[calc(100%-4rem)] max-sm:max-h-[min(calc(100%-4rem),max(60%,14rem))] w-max max-w-[min(20rem,calc(100%-4.5rem))] flex-col overflow-hidden karta-box text-neutral-900 " +
        // As wide as its content needs; search results need room.
        (search
          ? "min-w-[min(18rem,calc(100%-4.5rem))] "
          : "min-w-[min(13rem,calc(100%-4.5rem))] ") +
        (embed ? "px-2.5 py-1.5" : "px-3 py-2")
      }
    >
      <div className="flex shrink-0 items-start justify-between gap-2">
        <h1
          title={embed ? meta.title : undefined}
          className={`min-w-0 font-semibold ${embed ? "truncate text-sm" : "text-base leading-snug [overflow-wrap:anywhere]"}`}
        >
          {meta.title}
        </h1>
        {/* Without a description, the layers are all there is to fold. */}
        {meta.layers.length > 0 && !showDescription && (
          <button
            type="button"
            aria-label="Layers"
            aria-expanded={layersOpen}
            aria-controls={`${id}-layers`}
            onClick={() => setLayersOpen((open) => !open)}
            className={`shrink-0 rounded-md px-1 text-neutral-600 hover:text-neutral-900 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-primary-600 pointer-coarse:py-1.5 ${embed ? "py-[3px]" : "py-1"}`}
          >
            {layersOpen ? (
              <LuChevronUp className="size-3.5" aria-hidden />
            ) : (
              <LuChevronDown className="size-3.5" aria-hidden />
            )}
          </button>
        )}
      </div>
      {search}
      {/* Scrolls as one, so that a long legend never pushes anything out of reach.
          It gives way first: open search results keep their room. */}
      <div className="-mx-1 min-h-0 shrink-[9999] overflow-y-auto px-1 pb-0.5">
        {showDescription && (
          <div className="mt-1.5">
            <SectionButton
              label="Description"
              open={descriptionOpen}
              controls={`${id}-description`}
              onToggle={() => setDescriptionOpen((open) => !open)}
            />
            <div
              id={`${id}-description`}
              hidden={!descriptionOpen}
              className="mt-0.5 mb-2 max-h-40 overflow-y-auto text-sm text-neutral-700"
            >
              <MarkdownText text={meta.description ?? ""} breaks linksHere />
            </div>
          </div>
        )}
        {meta.layers.length > 0 && (
          <div
            className={
              showDescription ? "border-t border-neutral-200 pt-1" : layersOpen ? "mt-1" : ""
            }
          >
            {showDescription && (
              <SectionButton
                label="Layers"
                open={layersOpen}
                controls={`${id}-layers`}
                onToggle={() => setLayersOpen((open) => !open)}
              />
            )}
            <fieldset id={`${id}-layers`} hidden={!layersOpen} className="min-w-0">
              <legend className="sr-only">Layers</legend>
              <LayerSwitcher
                list={list}
                visible={visible}
                legends={legends}
                getImage={getImage}
                onToggle={onToggle}
              />
            </fieldset>
          </div>
        )}
      </div>
    </header>
  );
}
