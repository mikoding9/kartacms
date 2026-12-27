/**
 * A MapLibre map showing one layer through /pub/layers/{slug}/style.json, with a
 * basemap picker. Fills its container (give it a height).
 *
 * Decisions:
 * - The map is created once, after the first tile token arrives (D-044: the SPA
 *   never sends its session on the tile path). A change of slug or basemap calls
 *   `setStyle(url, {diff: false})`, a full reload so `style.load` always fires.
 *   A basemap-only change keeps the camera (saved before, restored with jumpTo
 *   after `style.load`); a new layer fits to the layer's extent.
 * - "Fit to layer" uses the `bounds` of the style source `karta:<slug>`, falling
 *   back to the style's center and zoom.
 * - Style request 401: clear the token, exchange a new one and load the style
 *   again, once. A second 401 shows an error. 404: "not found or not visible".
 * - Tile 401 on the layer's source: clear the token, exchange a new one and
 *   reload the source's tiles (`setTiles` with the same URLs), at most once per
 *   30 s so a layer that really refuses access cannot loop.
 * - Errors from basemap sources, sprites and glyphs are left to MapLibre (the
 *   console); the layer still shows.
 * - `previewLayers` (the style editor's unsaved edits) replace the layer's own
 *   style layers after every style load and whenever they change (styles/preview.ts).
 * - `highlight` (the Data tab's selected row, D-090) outlines a bounding box and
 *   zooms to it; once the row's geometry is given (D-129) it is drawn instead,
 *   without moving the camera again. The outline is drawn again after every style
 *   load (highlight.ts).
 * - The Data tab's links (D-153): `hover` outlines a box lightly without moving the
 *   camera; `onFeatureClick` takes a click on one of the layer's features instead
 *   of the popup; `onViewChange` gets the view after every move. A highlight with
 *   `fit: false` is drawn where it is, and a new `focus` zooms to it again.
 * - `tilesVersion` (D-126): a change reloads the layer's tiles in place (same
 *   URLs, `setTiles`), e.g. after a feature edit bumped the revision.
 * - `editing` (D-129): the Data tab's edit mode draws on this map (terra-draw,
 *   map/editing.ts), so clicks open no popup and the basemap stays as it is (a
 *   style reload would drop the drawing). `onMapReady` hands the map over after
 *   every style load, and null when it is removed.
 * - `valueEncoding` (a data raster, D-104): hovering or clicking reads the value
 *   under the cursor from the tile shown there (raster/readout.ts), and shows it.
 * - A popup asks for the feature's photos and files (D-186) where the style says the
 *   layer has them: through /api as the signed-in person, but with another token
 *   (`tokenSource`) through /pub, so that "View as <team>" shows what the team gets.
 * - `captureRef` gets a function that takes a thumbnail of what the map shows
 *   (D-123): one frame copied inside its `render` event (map/thumbnail.ts), so the
 *   map needs no `preserveDrawingBuffer`.
 */
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AttributionControl,
  type CameraOptions,
  type LngLatBoundsLike,
  type ErrorEvent as MapErrorEvent,
  Map as MapLibreMap,
  type MapMouseEvent,
  NavigationControl,
  type PointLike,
  Popup,
  ScaleControl,
  type StyleSpecification,
  setWorkerUrl,
} from "maplibre-gl";
// MapLibre finds its worker as a file beside its own module. Neither Vite's dev
// pre-bundling nor the production build keeps that file there, so hand MapLibre
// the worker as an asset URL instead.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { LuMaximize } from "react-icons/lu";
import useSWR from "swr";
import { ApiError, api, fetcher } from "../api/client.ts";
import type { Basemap, DemEncoding, StyleLayer } from "../api/types.ts";
import { popupAttachments } from "../attachments/popup.ts";
import { attachmentsPath, featureId } from "../attachments/popupFeature.ts";
import type { Attachment } from "../attachments/types.ts";
import { optionPicture } from "../basemaps/BasemapPicture.tsx";
import type { FieldView } from "../fields/format.ts";
import { popupContent, popupHeading, startPopup } from "../fields/popup.ts";
import { formatValue } from "../raster/raster.ts";
import { createValueReader } from "../raster/readout.ts";
import { applyPreview } from "../styles/preview.ts";
import { Alert, Button, Select, Spinner } from "../ui/index.tsx";
import { featureAttachments } from "../viewer/search.ts";
import { readViewerMeta, type ViewerLayer } from "../viewer/style.ts";
import { layerStyleUrl, useBasemapChoice } from "./basemapChoice.ts";
import { COMPASS_WORDS } from "./compass.ts";
import {
  applyHighlight,
  applyHover,
  type BBox,
  fitToBox,
  type HighlightTarget,
  toTarget,
  viewBox,
} from "./highlight.ts";
import { applyRaisedHighlight } from "./highlightRaised.ts";
import { nearestFirst } from "./nearestFirst.ts";
import { registerPmtilesProtocol } from "./pmtilesProtocol.ts";
import { captureMap } from "./thumbnail.ts";
import { sharedTileTokenSource, type TileTokenSource, useTileToken } from "./tileToken.ts";
import { createTransformRequest } from "./transformRequest.ts";

setWorkerUrl(maplibreWorkerUrl);
registerPmtilesProtocol();

const TILE_REFRESH_INTERVAL_MS = 30_000;

type Status =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "error"; title: string; message?: string | undefined };

interface Controller {
  load: (url: string, slug: string) => void;
  fit: () => void;
  url: () => string;
  preview: () => void;
  highlight: (target: HighlightTarget | null) => void;
  hover: (bbox: BBox | null) => void;
  reloadTiles: () => void;
}

/** How long the preview waits for edits to settle (dragging a colour picker) before redrawing. */
const PREVIEW_DELAY_MS = 120;

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

function samePath(a: string | undefined, b: string): boolean {
  if (!a) return false;
  try {
    const origin = window.location.origin;
    const left = new URL(a, origin);
    const right = new URL(b, origin);
    return left.origin === right.origin && left.pathname === right.pathname;
  } catch {
    return false;
  }
}

export function LayerMap({
  slug,
  className,
  styleId,
  previewLayers,
  onStyleLoad,
  tokenSource,
  notVisibleTitle = "Layer not found or not visible to you",
  highlight,
  valueEncoding,
  captureRef,
  tilesVersion,
  editing = false,
  onMapReady,
  hover,
  onFeatureClick,
  onViewChange,
  fields,
  popupTitle,
}: {
  slug: string;
  className?: string;
  /** Show this style of the layer instead of its default. */
  styleId?: string | undefined;
  /** Unsaved style layers (without source) to draw instead of the stored ones. */
  previewLayers?: StyleLayer[] | null | undefined;
  /** Called with the assembled style after each load, e.g. to read `metadata["karta:fonts"]`. */
  onStyleLoad?: ((style: StyleSpecification) => void) | undefined;
  /** Another tile token than the SPA's shared one, e.g. for "View as <team>". Fixed per mount. */
  tokenSource?: TileTokenSource | undefined;
  /** The message when the style answers 404. */
  notVisibleTitle?: string;
  /**
   * A [west, south, east, north] box in WGS84 to outline and zoom to, or a box with
   * the geometry to draw instead of it; null clears it.
   */
  highlight?: BBox | HighlightTarget | null | undefined;
  /** A data raster's encoding: show the value under the cursor. */
  valueEncoding?: DemEncoding | undefined;
  /** Set to a function that takes a thumbnail of the current view; null while there is no map. */
  captureRef?: RefObject<(() => Promise<Blob>) | null> | undefined;
  /** Change it to reload the layer's tiles in place. */
  tilesVersion?: number | undefined;
  /** Another tool draws on the map: no popups, and the basemap cannot change. */
  editing?: boolean;
  /** Gets the map after every style load, and null when it is removed. */
  onMapReady?: ((map: MapLibreMap | null) => void) | undefined;
  /** A box to outline lightly, without moving the camera (the Data tab's hovered row, D-153). */
  hover?: BBox | null | undefined;
  /** A click on one of the layer's features calls this instead of opening a popup (D-153). */
  onFeatureClick?:
    | ((feature: { id: string | number | undefined; properties: Record<string, unknown> }) => void)
    | undefined;
  /** The view after every move, as [west, south, east, north] (D-153). */
  onViewChange?: ((bbox: BBox) => void) | undefined;
  /** How the popup shows the attributes, from `fieldViews(layer)` (D-158). */
  fields?: readonly FieldView[] | undefined;
  /** The attribute whose value heads the popup. */
  popupTitle?: string | null | undefined;
}) {
  const shared = useTileToken(tokenSource === undefined);
  const [own, setOwn] = useState<{ token: string | undefined; error: ApiError | null }>({
    token: undefined,
    error: null,
  });
  useEffect(() => {
    if (!tokenSource) return;
    let live = true;
    tokenSource.get().then(
      (token) => live && setOwn({ token, error: null }),
      (error: unknown) =>
        live &&
        setOwn({
          token: undefined,
          error: error instanceof ApiError ? error : new ApiError(0, "unknown", "Reload the page."),
        }),
    );
    return () => {
      live = false;
    };
  }, [tokenSource]);
  const { token, error: tokenError } = tokenSource ? own : shared;
  const sourceRef = useRef<TileTokenSource>(tokenSource ?? sharedTileTokenSource);
  sourceRef.current = tokenSource ?? sharedTileTokenSource;
  const tokenSourceRef = useRef(tokenSource);
  tokenSourceRef.current = tokenSource;
  const notVisibleRef = useRef(notVisibleTitle);
  notVisibleRef.current = notVisibleTitle;
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (token) setStarted(true);
  }, [token]);

  const choice = useBasemapChoice((state) => state.choice);
  const setChoice = useBasemapChoice((state) => state.setChoice);
  const { data: basemapData } = useSWR<{ basemaps: Basemap[] }>("/api/basemaps", fetcher);
  const basemaps = basemapData?.basemaps;

  // A remembered basemap that no longer exists falls back to the default.
  useEffect(() => {
    if (!basemaps || choice === null || choice === "none") return;
    if (!basemaps.some((basemap) => basemap.id === choice)) setChoice(null);
  }, [basemaps, choice, setChoice]);

  const styleUrl = layerStyleUrl(slug, choice, styleId);
  const captureRefRef = useRef(captureRef);
  captureRefRef.current = captureRef;
  const latest = useRef({
    slug,
    styleUrl,
    previewLayers,
    onStyleLoad,
    highlight,
    valueEncoding,
    editing,
    onMapReady,
    hover,
    onFeatureClick,
    onViewChange,
    fields,
    popupTitle,
  });
  latest.current = {
    slug,
    styleUrl,
    previewLayers,
    onStyleLoad,
    highlight,
    valueEncoding,
    editing,
    onMapReady,
    hover,
    onFeatureClick,
    onViewChange,
    fields,
    popupTitle,
  };
  const [readout, setReadout] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<Controller | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [basemapUnavailable, setBasemapUnavailable] = useState(false);

  // Create the map once a token exists; destroy it on unmount.
  useEffect(() => {
    const container = containerRef.current;
    if (!started || !container) return;

    const state = {
      url: latest.current.styleUrl,
      slug: latest.current.slug,
      camera: null as CameraOptions | null,
      styleLoaded: false,
      styleRetried: false,
      tileRefreshing: false,
      lastTileRefresh: 0,
      highlight: toTarget(latest.current.highlight),
      // A highlight asked for before the style loaded is zoomed to once it has.
      fitHighlight: toTarget(latest.current.highlight)?.bbox != null,
      /** The layer as the style describes it. */
      entry: undefined as ViewerLayer | undefined,
    };

    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        style: state.url,
        transformRequest: createTransformRequest(() => sourceRef.current.current()),
        attributionControl: false,
        locale: COMPASS_WORDS,
      });
    } catch {
      setStatus({ kind: "error", title: "This browser cannot show maps (WebGL unavailable)" });
      return;
    }

    let disposed = false;
    let popup: Popup | null = null;
    const sourceId = () => `karta:${state.slug}`;

    // The compass shows the tilt, and tilts when it is dragged: raised shapes need it (D-234).
    map.addControl(new NavigationControl({ visualizePitch: true }), "top-right");
    map.addControl(new ScaleControl(), "bottom-left");
    map.addControl(new AttributionControl({ compact: true }), "bottom-right");

    const fitToLayer = (animate: boolean) => {
      const style = map.getStyle();
      const source = style?.sources?.[sourceId()] as { bounds?: number[] } | undefined;
      const bounds = source?.bounds;
      if (bounds && bounds.length === 4) {
        map.fitBounds(bounds as unknown as LngLatBoundsLike, { padding: 40, animate });
      } else if (style?.center) {
        const camera: CameraOptions = {
          center: style.center as [number, number],
          ...(style.zoom !== undefined ? { zoom: style.zoom } : {}),
        };
        if (animate) map.easeTo(camera);
        else map.jumpTo(camera);
      }
    };

    const setStyle = (url: string) => {
      state.styleLoaded = false;
      setStatus({ kind: "loading" });
      map.setStyle(url, { diff: false });
    };

    const load = (url: string, nextSlug: string) => {
      const center = map.getCenter();
      state.camera =
        nextSlug === state.slug
          ? {
              center: [center.lng, center.lat],
              zoom: map.getZoom(),
              bearing: map.getBearing(),
              pitch: map.getPitch(),
            }
          : null;
      state.url = url;
      state.slug = nextSlug;
      state.styleRetried = false;
      state.lastTileRefresh = 0;
      popup?.remove();
      popup = null;
      setBasemapUnavailable(false);
      setStyle(url);
    };

    const retryStyle = async () => {
      state.styleRetried = true;
      sourceRef.current.clear();
      try {
        await sourceRef.current.get();
      } catch (error) {
        if (disposed) return;
        setStatus({
          kind: "error",
          title: "The map could not be shown",
          message: error instanceof Error ? error.message : "Reload the page.",
        });
        return;
      }
      if (!disposed) setStyle(state.url);
    };

    const refreshTiles = async () => {
      const now = Date.now();
      if (state.tileRefreshing || now - state.lastTileRefresh < TILE_REFRESH_INTERVAL_MS) return;
      state.tileRefreshing = true;
      state.lastTileRefresh = now;
      sourceRef.current.clear();
      try {
        await sourceRef.current.get();
      } catch {
        return;
      } finally {
        state.tileRefreshing = false;
      }
      if (disposed) return;
      const source = map.getSource(sourceId()) as
        | { tiles?: string[]; setTiles?: (tiles: string[]) => unknown }
        | undefined;
      if (source?.tiles && source.setTiles) source.setTiles([...source.tiles]);
    };

    const preview = () => {
      const layers = latest.current.previewLayers;
      if (disposed || !state.styleLoaded || !layers) return;
      applyPreview(map, state.slug, layers);
    };

    map.on("style.load", () => {
      if (disposed) return;
      state.styleLoaded = true;
      if (state.camera) map.jumpTo(state.camera);
      else fitToLayer(false);
      state.camera = null;
      if (state.highlight) {
        applyHighlight(map, state.highlight);
        applyRaisedHighlight(map, sourceId(), state.highlight.feature);
        if (state.fitHighlight && state.highlight.bbox) fitToBox(map, state.highlight.bbox);
      }
      state.fitHighlight = false;
      applyHover(map, latest.current.hover ?? null);
      latest.current.onViewChange?.(viewBox(map));
      const style = map.getStyle();
      const metadata = style?.metadata as Record<string, unknown> | undefined;
      setBasemapUnavailable(metadata?.["karta:basemapStatus"] === "unavailable");
      state.entry = style && readViewerMeta(style).layers.find((item) => item.slug === state.slug);
      if (style) latest.current.onStyleLoad?.(style);
      preview();
      setStatus({ kind: "ready" });
      latest.current.onMapReady?.(map);
    });

    map.on("error", (event: MapErrorEvent) => {
      if (disposed) return;
      const error = event.error as { status?: number; url?: string; message?: string };
      const eventSource = (event as { sourceId?: string }).sourceId;
      if (eventSource) {
        if (eventSource === sourceId() && error.status === 401) void refreshTiles();
        return;
      }
      const isStyleError =
        !state.styleLoaded && (error.url === undefined || samePath(error.url, state.url));
      if (!isStyleError) return;
      if (error.status === 401 && !state.styleRetried) {
        void retryStyle();
      } else if (error.status === 404) {
        setStatus({ kind: "error", title: notVisibleRef.current });
      } else if (error.status === 401) {
        setStatus({
          kind: "error",
          title: "The map could not be shown",
          message: "Reload the page. If it goes on, tell whoever runs this server.",
        });
      } else {
        setStatus({ kind: "error", title: "The map could not be loaded", message: error.message });
      }
    });

    const kartaFeatures = (point: PointLike) =>
      map
        .queryRenderedFeatures(point)
        .filter((feature) => typeof feature.source === "string" && feature.source === sourceId());

    /** The photos and files of a clicked feature; null where there are none to ask for. */
    const attachmentsFor = (feature: { id?: unknown; properties: unknown }) => {
      const { entry } = state;
      const id = featureId(entry?.attachments, feature);
      if (!entry?.attachments || id === null) return null;
      const hint = entry.attachments;
      return popupAttachments(async (signal) => {
        const own = tokenSourceRef.current;
        if (own) {
          const url = attachmentsPath(`/pub/layers/${encodeURIComponent(entry.slug)}`, id, hint);
          return featureAttachments(url, await own.get(), signal);
        }
        const url = attachmentsPath(`/api/layers/${encodeURIComponent(entry.layerId)}`, id, hint);
        const answer = await api<{ attachments: Attachment[] }>(url, { signal });
        return answer.attachments;
      });
    };

    map.on("click", (event: MapMouseEvent) => {
      if (latest.current.editing) return;
      if (latest.current.valueEncoding) {
        readValue(event);
        return;
      }
      const [feature] = nearestFirst(map, event.point, kartaFeatures(event.point));
      popup?.remove();
      popup = null;
      if (!feature) return;
      const onFeatureClick = latest.current.onFeatureClick;
      if (onFeatureClick) {
        onFeatureClick({
          id: feature.id,
          properties: (feature.properties ?? {}) as Record<string, unknown>,
        });
        return;
      }
      const views = latest.current.fields ?? [];
      const name = feature.id === undefined ? "Feature" : `Feature ${feature.id}`;
      const heading = popupHeading(
        name,
        latest.current.popupTitle ?? null,
        feature.properties,
        views,
      );
      const attachments = attachmentsFor(feature);
      const content = popupContent({
        ...heading,
        properties: feature.properties,
        fields: views,
        extra: attachments?.element,
      });
      popup = new Popup({ maxWidth: "320px" })
        .setLngLat(event.lngLat)
        .setDOMContent(content)
        .addTo(map);
      startPopup(content, popup);
      attachments?.start(popup);
    });

    map.on("mousemove", (event: MapMouseEvent) => {
      if (latest.current.editing) return;
      if (latest.current.valueEncoding) {
        readValue(event);
        return;
      }
      map.getCanvas().style.cursor = kartaFeatures(event.point).length > 0 ? "pointer" : "";
    });

    // The value under the cursor of a data raster: one read at a time, the latest wins.
    const reader = createValueReader(() => sourceRef.current.current());
    let reading = false;
    let next: MapMouseEvent | null = null;
    let readSeq = 0;
    const readValue = (event: MapMouseEvent) => {
      next = event;
      if (!reading) void drain();
    };
    const drain = async () => {
      reading = true;
      while (next && !disposed) {
        const event = next;
        next = null;
        const encoding = latest.current.valueEncoding;
        // The source object, not getStyle(): that copies the whole style on every move.
        const source = map.getSource(sourceId()) as
          | { tiles?: string[]; minzoom?: number; maxzoom?: number }
          | undefined;
        const template = source?.tiles?.[0];
        if (!encoding || !template) break;
        const seq = ++readSeq;
        const value = await reader.valueAt(
          { template, minZoom: source.minzoom ?? 0, maxZoom: source.maxzoom ?? 22 },
          encoding,
          event.lngLat.lng,
          event.lngLat.lat,
          map.getZoom(),
        );
        if (!disposed && seq === readSeq) setReadout(value === null ? null : formatValue(value));
      }
      reading = false;
    };
    map.on("mouseout", () => {
      next = null;
      readSeq += 1;
      setReadout(null);
    });

    const sameBox = (a: BBox | null | undefined, b: BBox | null | undefined) =>
      (a ?? null) === (b ?? null) || (!!a && !!b && a.every((value, index) => value === b[index]));
    const highlight = (target: HighlightTarget | null) => {
      const previous = state.highlight;
      const refocus = !!target?.focus && target.focus !== previous?.focus;
      if (
        previous &&
        target &&
        sameBox(previous.bbox, target.bbox) &&
        previous.geometry === target.geometry &&
        previous.feature?.id === target.feature?.id &&
        !refocus
      ) {
        return;
      }
      state.highlight = target;
      // Only a new box moves the camera: the geometry arriving for the same row does not.
      const moved =
        !!target?.bbox &&
        (refocus || (target.fit !== false && !sameBox(previous?.bbox, target.bbox)));
      if (!state.styleLoaded) {
        state.fitHighlight = moved || state.fitHighlight;
        return;
      }
      applyHighlight(map, target);
      applyRaisedHighlight(map, sourceId(), target?.feature);
      if (moved && target?.bbox) fitToBox(map, target.bbox);
    };

    map.on("moveend", () => {
      if (!disposed && state.styleLoaded) latest.current.onViewChange?.(viewBox(map));
    });

    const hoverBox = (bbox: BBox | null) => {
      if (!disposed && state.styleLoaded) applyHover(map, bbox);
    };

    const reloadTiles = () => {
      if (disposed || !state.styleLoaded) return;
      const source = map.getSource(sourceId()) as
        | { tiles?: string[]; setTiles?: (tiles: string[]) => unknown }
        | undefined;
      if (source?.tiles && source.setTiles) source.setTiles([...source.tiles]);
    };

    controllerRef.current = {
      load,
      fit: () => fitToLayer(true),
      url: () => state.url,
      preview,
      highlight,
      hover: hoverBox,
      reloadTiles,
    };
    const capture = captureRefRef.current;
    if (capture) {
      capture.current = () =>
        state.styleLoaded ? captureMap(map) : Promise.reject(new Error("The map is not ready."));
    }

    return () => {
      disposed = true;
      controllerRef.current = null;
      if (capture) capture.current = null;
      popup?.remove();
      latest.current.onMapReady?.(null);
      map.remove();
    };
  }, [started]);

  // A new layer or basemap: reload the style in the existing map.
  useEffect(() => {
    const controller = controllerRef.current;
    if (controller && controller.url() !== styleUrl) controller.load(styleUrl, slug);
  }, [styleUrl, slug]);

  // The selected row: outline it and zoom to it.
  useEffect(() => {
    controllerRef.current?.highlight(toTarget(highlight));
  }, [highlight]);

  // The hovered row: a light outline, the camera stays.
  useEffect(() => {
    controllerRef.current?.hover(hover ?? null);
  }, [hover]);

  // The layer's data changed (an edit): fetch its tiles again.
  const firstTilesVersion = useRef(tilesVersion);
  useEffect(() => {
    if (tilesVersion === firstTilesVersion.current) return;
    firstTilesVersion.current = tilesVersion;
    controllerRef.current?.reloadTiles();
  }, [tilesVersion]);

  // Unsaved edits: redraw once they settle.
  useEffect(() => {
    if (!previewLayers) return;
    const timer = setTimeout(() => controllerRef.current?.preview(), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [previewLayers]);

  const defaultBasemap = basemaps?.find((basemap) => basemap.isDefault) ?? basemaps?.[0];
  const showPicker = basemaps === undefined || basemaps.length > 0;

  let overlay: ReactNode = null;
  if (status.kind === "error") {
    overlay = (
      <div className="absolute inset-0 flex items-center justify-center bg-surface/80 p-4">
        <div className="max-w-sm">
          <Alert title={status.title}>{status.message}</Alert>
        </div>
      </div>
    );
  } else if (!started && tokenError) {
    overlay = (
      <div className="absolute inset-0 flex items-center justify-center bg-surface/80 p-4">
        <div className="max-w-sm">
          <Alert title="The map could not be shown">{tokenError.message}</Alert>
        </div>
      </div>
    );
  } else if (!started || status.kind === "loading") {
    overlay = (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <Spinner className="size-6 text-neutral-500" label="Loading map" />
      </div>
    );
  }

  return (
    <section
      aria-label={`Map preview of ${slug}`}
      className={cx("relative h-full min-h-48 w-full overflow-hidden bg-neutral-100", className)}
    >
      {/* MapLibre's CSS sets position: relative on the map element itself, so the
          positioned box is a wrapper and the map element just fills it. */}
      <div className="absolute inset-0">
        <div ref={containerRef} className="h-full w-full" />
      </div>

      {/* Leaves the zoom buttons' column free, and wraps on a narrow map. */}
      <div className="absolute top-2 left-2 z-10 flex max-w-[calc(100%-4rem)] flex-col items-start gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {showPicker && (
            <div className="flex items-center gap-1 rounded-md bg-surface/90 px-2 py-1 text-xs text-neutral-700 shadow">
              <span aria-hidden>Basemap</span>
              <Select
                aria-label="Basemap"
                className="w-48 py-0.5 text-xs"
                disabled={editing}
                value={choice ?? ""}
                onValueChange={(next) => setChoice(next === "" ? null : next)}
                options={[
                  {
                    value: "",
                    label: defaultBasemap ? `${defaultBasemap.name} (default)` : "Default basemap",
                    picture: optionPicture(defaultBasemap),
                  },
                  ...(basemaps ?? [])
                    .filter((basemap) => basemap.id !== defaultBasemap?.id)
                    .map((basemap) => ({
                      value: basemap.id,
                      label: basemap.name,
                      picture: optionPicture(basemap),
                    })),
                  { value: "none", label: "No basemap" },
                ]}
              />
            </div>
          )}
          <Button
            className="bg-surface/90 px-2 py-1 text-xs shadow"
            disabled={status.kind !== "ready"}
            onClick={() => controllerRef.current?.fit()}
          >
            <LuMaximize aria-hidden className="size-3.5" />
            Fit to layer
          </Button>
        </div>

        {valueEncoding && readout && status.kind === "ready" && (
          <p
            role="status"
            aria-label="Value under the cursor"
            className="rounded-md bg-surface/90 px-2 py-1 font-mono text-xs text-neutral-900 shadow"
          >
            {readout}
          </p>
        )}
      </div>

      {basemapUnavailable && status.kind === "ready" && (
        <p
          role="status"
          className="absolute bottom-8 left-1/2 z-10 -translate-x-1/2 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-900 shadow"
        >
          Basemap unavailable — showing the layer only
        </p>
      )}

      {overlay}
    </section>
  );
}
