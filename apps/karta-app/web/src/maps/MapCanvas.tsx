/**
 * The map editor's canvas: MapLibre showing /pub/maps/{slug}/style.json, with
 * the draft's kartaCMS layers rebuilt in the browser (overlay.ts). Fills its
 * container.
 *
 * - The map is created once a tile token exists (D-044), as in LayerMap. A new
 *   style URL (another basemap, a new slug after Save) reloads the style with
 *   `setStyle(url, {diff: false})` and keeps the camera.
 * - Sources come from the loaded style. A layer added in the draft is not in it
 *   yet: its source is taken from /pub/layers/{slug}/style.json?basemap=none
 *   (fetched with the token), which is exactly what the server would put in the
 *   map. The same document gives the style layers of a layer that has no style
 *   of its own (the server's starting style).
 * - The overlay waits until every draft layer's styles are known, so the saved
 *   map shows as the server drew it until then, without a flash.
 * - Style 401: new token, one retry. Style 404: one retry after a second (a map
 *   just created may not be in the server's catalog cache yet), then an error.
 *   Tile 401 on a karta source: new token and reload those sources, at most
 *   once per 30 s.
 * - `captureSettled` waits until the map shows what it was given last: its style
 *   loaded, the overlay applied, and MapLibre idle (tiles and transitions done).
 * - `captureThumbnail` copies one frame inside its `render` event (map/thumbnail.ts),
 *   so the map does not need `preserveDrawingBuffer`.
 */
import type { BasemapLook, MapScene } from "@karta/job-types/map-page";
import { type BasemapLayer, TERRAIN_SOURCE } from "@karta/job-types/map-scene";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AttributionControl,
  type CameraOptions,
  type LngLatBoundsLike,
  type ErrorEvent as MapErrorEvent,
  Map as MapLibreMap,
  type MapMouseEvent,
  NavigationControl,
  Popup,
  ScaleControl,
  setWorkerUrl,
} from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { MapView, StyleLayer } from "../api/types.ts";
import type { FieldView } from "../fields/format.ts";
import { popupContent, popupHeading, startPopup } from "../fields/popup.ts";
import { COMPASS_WORDS } from "../map/compass.ts";
import { featuresAt } from "../map/featuresAt.ts";
import { registerPmtilesProtocol } from "../map/pmtilesProtocol.ts";
import { redrawTerrain } from "../map/redrawTerrain.ts";
import { captureMap } from "../map/thumbnail.ts";
import { clearTileToken, currentTileToken, getTileToken, useTileToken } from "../map/tileToken.ts";
import { createTransformRequest, tokenHeader } from "../map/transformRequest.ts";
import { Alert, Spinner } from "../ui/index.tsx";
import { applyBasemapLook, applyScene, type PlainStyle, plainStyle } from "./canvasScene.ts";
import { type Extent, viewFromCamera } from "./draft.ts";
import {
  applyOverlay,
  buildOverlay,
  KARTA_PREFIX,
  type OverlayLayerInput,
  type SourceSpec,
  sourceIdOf,
} from "./overlay.ts";

setWorkerUrl(maplibreWorkerUrl);
registerPmtilesProtocol();

const TILE_REFRESH_INTERVAL_MS = 30_000;
const OVERLAY_DELAY_MS = 120;
const NOT_FOUND_RETRY_MS = 1_000;

export interface MapCanvasController {
  /** The current camera as a view to save; null before the map is ready. */
  getView(): MapView | null;
  /** Fit the camera to an extent (west, south, east, north). */
  fitExtent(extent: Extent): void;
  /** A thumbnail of what the map shows now (D-123); rejects before the map is ready. */
  captureThumbnail(): Promise<Blob>;
  /**
   * The same once the map shows all of the present props: after a change that
   * needs other styles, sources or tiles. Waits as long as that takes, and
   * rejects when `signal` aborts.
   */
  captureSettled(signal: AbortSignal): Promise<Blob>;
}

/** How a click names the layer it hit, and shows its feature. */
export interface InspectLayer {
  title: string;
  fields: FieldView[];
  popupTitle: string | null;
}

type Status =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "error"; title: string; message?: string | undefined };

/** A layer's own style document, for a source or style layers missing from the map's style. */
type LayerDoc = { source: SourceSpec | null; layers: StyleLayer[] } | "failed";

/** Fetches /pub/layers/{slug}/style.json without a basemap and picks out the layer's part. */
export async function fetchLayerDoc(slug: string): Promise<LayerDoc> {
  const token = await getTileToken();
  const url = `/pub/layers/${encodeURIComponent(slug)}/style.json?basemap=none`;
  const response = await fetch(url, {
    headers: { ...tokenHeader(url, token), accept: "application/json" },
  });
  if (!response.ok) return "failed";
  const style = (await response.json()) as {
    sources?: Record<string, SourceSpec>;
    layers?: StyleLayer[];
  };
  const sourceId = sourceIdOf(slug);
  const prefix = `${sourceId}:`;
  const layers = (style.layers ?? [])
    .filter((layer) => layer.id.startsWith(prefix))
    .map((layer) => {
      const { source: _s, "source-layer": _sl, ...rest } = layer;
      return { ...rest, id: layer.id.slice(prefix.length) } as StyleLayer;
    });
  return { source: style.sources?.[sourceId] ?? null, layers };
}

export function MapCanvas({
  styleUrl,
  title,
  layers,
  controllerRef,
  onMapReady,
  onStartingStyle,
  onBasemapLayers,
  inspect,
  basemapLook,
  scene,
  terrain = null,
}: {
  /** What the draft changes in the basemap, and its scene (D-205). */
  basemapLook?: BasemapLook | undefined;
  scene?: MapScene | undefined;
  /** The elevation layer that the ground's heights come from. */
  terrain?: { slug: string; exaggeration: number } | null;
  styleUrl: string;
  /** For the region's name. */
  title: string;
  /** The draft's layers, bottom first. */
  layers: OverlayLayerInput[];
  controllerRef?: RefObject<MapCanvasController | null>;
  /** Gets the map after its style loads, and null when it is removed. */
  onMapReady?: ((map: MapLibreMap | null) => void) | undefined;
  /** The style layers the server draws a layer with, once fetched for one without a style. */
  onStartingStyle?: ((slug: string, layers: StyleLayer[]) => void) | undefined;
  /** The basemap's layers as they came, once its style loads; null while another one loads. */
  onBasemapLayers?: ((layers: readonly BasemapLayer[] | null) => void) | undefined;
  /** What a click on a layer's feature shows, by the layer's slug (D-202). */
  inspect?: ((slug: string) => InspectLayer | null) | undefined;
}) {
  const latest = useRef({ onMapReady, onStartingStyle, onBasemapLayers, inspect });
  latest.current = { onMapReady, onStartingStyle, onBasemapLayers, inspect };
  /** The colour behind the map, which a thumbnail has where the canvas is empty (D-230). */
  const behindRef = useRef(scene?.background);
  behindRef.current = scene?.background;
  const { token, error: tokenError } = useTileToken();
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (token) setStarted(true);
  }, [token]);

  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const loadRef = useRef<((url: string) => void) | null>(null);
  const urlRef = useRef(styleUrl);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [basemapUnavailable, setBasemapUnavailable] = useState(false);
  /** Bumped on each style load, so the overlay is applied again. */
  const [styleGeneration, setStyleGeneration] = useState(0);
  /** The loaded style as it came, and how its basemap is drawn now. */
  const plainRef = useRef<PlainStyle | null>(null);
  /** The overlay on the map is of the present props. */
  const drawnRef = useRef(false);
  /** How many wait for the map to settle: it is asked for a frame, as it may have nothing to draw. */
  const waitingRef = useRef(0);
  /** kartaCMS sources seen in loaded styles and fetched layer documents. */
  const [sources, setSources] = useState<Record<string, SourceSpec>>({});
  const [docs, setDocs] = useState<Record<string, LayerDoc | "pending">>({});

  // Create the map once a token exists; destroy it on unmount.
  useEffect(() => {
    const container = containerRef.current;
    if (!started || !container) return;

    const state = {
      url: urlRef.current,
      camera: null as CameraOptions | null,
      styleLoaded: false,
      styleRetried: false,
      notFoundRetried: false,
      tileRefreshing: false,
      lastTileRefresh: 0,
    };

    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        style: state.url,
        transformRequest: createTransformRequest(currentTileToken),
        attributionControl: false,
        locale: COMPASS_WORDS,
      });
    } catch {
      setStatus({ kind: "error", title: "This browser cannot show maps (WebGL unavailable)" });
      return;
    }
    let disposed = false;
    mapRef.current = map;
    map.addControl(new ScaleControl(), "bottom-left");
    map.addControl(new AttributionControl({ compact: true }), "bottom-right");
    map.addControl(new NavigationControl({ visualizePitch: true }), "bottom-right");

    const setStyle = (url: string) => {
      state.styleLoaded = false;
      // Nothing can be changed in a style that is still loading.
      plainRef.current = null;
      latest.current.onBasemapLayers?.(null);
      drawnRef.current = false;
      setStatus({ kind: "loading" });
      map.setStyle(url, { diff: false });
    };

    loadRef.current = (url: string) => {
      const center = map.getCenter();
      state.camera = {
        center: [center.lng, center.lat],
        zoom: map.getZoom(),
        bearing: map.getBearing(),
        pitch: map.getPitch(),
      };
      state.url = url;
      state.styleRetried = false;
      state.notFoundRetried = false;
      state.lastTileRefresh = 0;
      setBasemapUnavailable(false);
      setStyle(url);
    };

    map.on("style.load", () => {
      if (disposed) return;
      state.styleLoaded = true;
      if (state.camera) map.jumpTo(state.camera);
      state.camera = null;
      const style = map.getStyle();
      const metadata = style?.metadata as Record<string, unknown> | undefined;
      plainRef.current = style ? plainStyle(style) : null;
      latest.current.onBasemapLayers?.(plainRef.current?.base ?? null);
      setBasemapUnavailable(metadata?.["karta:basemapStatus"] === "unavailable");
      const found: Record<string, SourceSpec> = {};
      for (const [id, source] of Object.entries(style?.sources ?? {})) {
        if (id.startsWith(KARTA_PREFIX)) found[id] = source as SourceSpec;
      }
      setSources((current) => ({ ...current, ...found }));
      setStyleGeneration((value) => value + 1);
      setStatus({ kind: "ready" });
      latest.current.onMapReady?.(map);
    });

    // Which layer and feature is there: for the author, so it isn't the visitor's popup.
    map.on("click", (event: MapMouseEvent) => {
      const feature = featuresAt(map, event.point).find((item) =>
        item.layer.id.startsWith(KARTA_PREFIX),
      );
      const slug = feature?.layer.id.split(":")[1];
      const layer = slug ? latest.current.inspect?.(slug) : null;
      if (!feature || !layer) return;
      const { properties } = feature;
      const { title, fields, popupTitle } = layer;
      const content = popupContent({
        ...popupHeading(title, popupTitle, properties, fields),
        properties,
        fields,
      });
      const popup = new Popup({ maxWidth: "320px" })
        .setLngLat(event.lngLat)
        .setDOMContent(content)
        .addTo(map);
      startPopup(content, popup);
    });

    // A hand over what a click tells about.
    let frame = 0;
    const point = (event: MapMouseEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (disposed) return;
        const over = featuresAt(map, event.point).some((item) => {
          const slug = item.layer.id.startsWith(KARTA_PREFIX) && item.layer.id.split(":")[1];
          return slug && latest.current.inspect?.(slug);
        });
        map.getCanvas().style.cursor = over ? "pointer" : "";
      });
    };
    map.on("mousemove", point);
    map.on("movestart", () => {
      cancelAnimationFrame(frame);
      map.getCanvas().style.cursor = "";
    });

    const retryStyle = async () => {
      state.styleRetried = true;
      clearTileToken();
      try {
        await getTileToken();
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
      clearTileToken();
      try {
        await getTileToken();
      } catch {
        return;
      } finally {
        state.tileRefreshing = false;
      }
      if (disposed) return;
      for (const id of Object.keys(map.getStyle()?.sources ?? {})) {
        if (!id.startsWith(KARTA_PREFIX)) continue;
        const source = map.getSource(id) as
          | { tiles?: string[]; setTiles?: (tiles: string[]) => unknown }
          | undefined;
        if (source?.tiles && source.setTiles) source.setTiles([...source.tiles]);
      }
    };

    map.on("error", (event: MapErrorEvent) => {
      if (disposed) return;
      const error = event.error as { status?: number; url?: string; message?: string };
      const eventSource = (event as { sourceId?: string }).sourceId;
      if (eventSource) {
        if (eventSource.startsWith(KARTA_PREFIX) && error.status === 401) void refreshTiles();
        return;
      }
      if (state.styleLoaded) return;
      if (error.url !== undefined && !samePath(error.url, state.url)) return;
      if (error.status === 401 && !state.styleRetried) {
        void retryStyle();
      } else if (error.status === 404 && !state.notFoundRetried) {
        state.notFoundRetried = true;
        setTimeout(() => {
          if (!disposed) setStyle(state.url);
        }, NOT_FOUND_RETRY_MS);
      } else if (error.status === 404) {
        setStatus({ kind: "error", title: "Map not found or not visible to you" });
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

    if (controllerRef) {
      controllerRef.current = {
        getView: () => {
          if (!state.styleLoaded) return null;
          const center = map.getCenter();
          return viewFromCamera({
            lng: center.lng,
            lat: center.lat,
            zoom: map.getZoom(),
            bearing: map.getBearing(),
            pitch: map.getPitch(),
          });
        },
        fitExtent: (extent) =>
          map.fitBounds(extent as unknown as LngLatBoundsLike, { padding: 40, maxZoom: 14 }),
        captureThumbnail: () =>
          state.styleLoaded
            ? captureMap(map, { background: behindRef.current })
            : Promise.reject(new Error("The map is not ready.")),
        captureSettled: (signal) =>
          new Promise<Blob>((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            const stop = () => {
              waitingRef.current -= 1;
              map.off("idle", look);
              signal.removeEventListener("abort", abort);
            };
            const look = () => {
              // With new access on its way, the tiles that were refused come again.
              if (!state.styleLoaded || !drawnRef.current || state.tileRefreshing) return;
              stop();
              captureMap(map, { background: behindRef.current }).then(resolve, reject);
            };
            const abort = () => {
              stop();
              reject(signal.reason);
            };
            waitingRef.current += 1;
            map.on("idle", look);
            signal.addEventListener("abort", abort);
            map.triggerRepaint();
          }),
      };
    }

    return () => {
      disposed = true;
      loadRef.current = null;
      mapRef.current = null;
      if (controllerRef) controllerRef.current = null;
      latest.current.onMapReady?.(null);
      latest.current.onBasemapLayers?.(null);
      map.remove();
    };
  }, [started, controllerRef]);

  // Another basemap or slug: reload the style in the same map.
  useEffect(() => {
    if (urlRef.current === styleUrl) return;
    urlRef.current = styleUrl;
    loadRef.current?.(styleUrl);
  }, [styleUrl]);

  // Fetch the layer document of draft layers with no known source or no style of their own.
  const needDocs = useMemo(
    () =>
      styleGeneration === 0
        ? []
        : layers
            .filter(
              (layer) =>
                !sources[sourceIdOf(layer.slug)] ||
                (layer.styles !== null && layer.styles.length === 0),
            )
            .map((layer) => layer.slug),
    [layers, sources, styleGeneration],
  );
  useEffect(() => {
    for (const slug of needDocs) {
      if (docs[slug] !== undefined) continue;
      setDocs((current) => ({ ...current, [slug]: "pending" }));
      fetchLayerDoc(slug)
        .catch((): LayerDoc => "failed")
        .then((doc) => {
          setDocs((current) => ({ ...current, [slug]: doc }));
          if (doc !== "failed") latest.current.onStartingStyle?.(slug, doc.layers);
          if (doc !== "failed" && doc.source) {
            const source = doc.source;
            setSources((current) =>
              current[sourceIdOf(slug)] ? current : { ...current, [sourceIdOf(slug)]: source },
            );
          }
        });
    }
  }, [needDocs, docs]);

  // Rebuild the overlay once everything it needs is known, after edits settle.
  const overlayReady =
    styleGeneration > 0 &&
    layers.every((layer) => layer.styles !== null) &&
    needDocs.every((slug) => docs[slug] !== undefined && docs[slug] !== "pending");
  useEffect(() => {
    drawnRef.current = false;
    // A new style load (styleGeneration) brings back the saved layers: apply again.
    if (!overlayReady || styleGeneration === 0) return;
    const timer = setTimeout(() => {
      const map = mapRef.current;
      if (!map || status.kind !== "ready") return;
      const inputs = layers.map((layer) => {
        const doc = docs[layer.slug];
        return doc && doc !== "pending" && doc !== "failed"
          ? { ...layer, fallback: doc.layers }
          : layer;
      });
      const overlay = buildOverlay(inputs, sources);
      const heights = terrain ? sources[sourceIdOf(terrain.slug)] : undefined;
      const now = map.getTerrain();
      if (heights?.type === "raster-dem") overlay.sources[TERRAIN_SOURCE] = heights;
      // Its source can't be taken away while the ground stands on it.
      else if (now) map.setTerrain(null);
      applyOverlay(map, overlay);
      if (terrain && heights?.type === "raster-dem") {
        const { exaggeration } = terrain;
        if (now?.source !== TERRAIN_SOURCE || now.exaggeration !== exaggeration) {
          map.setTerrain({ source: TERRAIN_SOURCE, exaggeration });
        }
        redrawTerrain(map);
      }
      drawnRef.current = true;
      if (waitingRef.current > 0) map.triggerRepaint();
    }, OVERLAY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [overlayReady, layers, docs, sources, status.kind, styleGeneration, terrain]);

  // The basemap's colours and the scene, changed in place.
  useEffect(() => {
    const map = mapRef.current;
    const plain = plainRef.current;
    if (!map || !plain || styleGeneration === 0 || status.kind !== "ready") return;
    applyBasemapLook(map, plain, basemapLook);
    applyScene(map, plain, scene);
    redrawTerrain(map);
  }, [basemapLook, scene, status.kind, styleGeneration]);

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
      aria-label={`Map: ${title}`}
      className="map-editor-canvas relative h-full min-h-48 w-full overflow-hidden"
    >
      <div className="absolute inset-0">
        <div ref={containerRef} className="h-full w-full" />
      </div>
      {basemapUnavailable && status.kind === "ready" && (
        <p
          role="status"
          className="absolute bottom-8 left-1/2 z-10 -translate-x-1/2 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-900 shadow"
        >
          Basemap unavailable — showing the layers only
        </p>
      )}
      {overlay}
    </section>
  );
}

function samePath(a: string, b: string): boolean {
  try {
    const origin = window.location.origin;
    const left = new URL(a, origin);
    const right = new URL(b, origin);
    return left.origin === right.origin && left.pathname === right.pathname;
  } catch {
    return false;
  }
}
