/**
 * The map editor's draft (D-069): everything Save sends, kept in the browser
 * until then. Layers are bottom first, as the API orders them; the panel shows
 * them top first.
 */
import type { KartaMap, Layer, MapLayerInput, MapSaveBody, MapView } from "../api/types.ts";
import { canonicalJson } from "../styles/spec.ts";

export interface MapDraft {
  title: string;
  slug: string;
  description: string;
  /** Catalogue keywords (D-122), already normalized by the keywords field. */
  keywords: string[];
  basemapId: string | null;
  noBasemap: boolean;
  view: MapView | null;
  /** Bottom first (index 0 is drawn first). */
  layers: MapLayerInput[];
}

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_MAP_LAYERS = 100;

export function draftFromMap(map: KartaMap): MapDraft {
  return {
    title: map.title,
    slug: map.slug,
    description: map.description ?? "",
    keywords: map.keywords ?? [],
    basemapId: map.basemapId,
    noBasemap: map.noBasemap,
    view: map.view,
    layers: map.layers.map(({ layerId, styleId, visible, opacity }) => ({
      layerId,
      styleId,
      visible,
      opacity,
    })),
  };
}

export const sameDraft = (a: MapDraft, b: MapDraft) => canonicalJson(a) === canonicalJson(b);

export function saveBody(draft: MapDraft, revision: number): MapSaveBody {
  const description = draft.description.trim();
  return {
    revision,
    slug: draft.slug.trim(),
    title: draft.title.trim(),
    description: description === "" ? null : description,
    keywords: draft.keywords,
    basemapId: draft.noBasemap ? null : draft.basemapId,
    noBasemap: draft.noBasemap,
    view: draft.view,
    layers: draft.layers.map(({ layerId, styleId, visible, opacity }) => ({
      layerId,
      styleId,
      visible,
      opacity,
    })),
  };
}

export interface DraftErrors {
  title?: string;
  slug?: string;
  description?: string;
}

export function validateDraft(draft: MapDraft): DraftErrors {
  const errors: DraftErrors = {};
  const title = draft.title.trim();
  if (title === "") errors.title = "Give the map a title.";
  else if (title.length > 200) errors.title = "At most 200 characters.";
  const slug = draft.slug.trim();
  if (slug === "") errors.slug = "Give the map a slug.";
  else if (slug.length > 100) errors.slug = "At most 100 characters.";
  else if (!SLUG_PATTERN.test(slug))
    errors.slug = "Lowercase letters, digits and single hyphens, e.g. city-parks.";
  if (draft.description.trim().length > 5000) errors.description = "At most 5,000 characters.";
  return errors;
}

/** The basemap selection as one value: "" the instance default, "none", or a basemap id. */
export function basemapValue(draft: Pick<MapDraft, "basemapId" | "noBasemap">): string {
  if (draft.noBasemap) return "none";
  return draft.basemapId ?? "";
}

export function withBasemapValue(draft: MapDraft, value: string): MapDraft {
  if (value === "none") return { ...draft, basemapId: null, noBasemap: true };
  return { ...draft, basemapId: value === "" ? null : value, noBasemap: false };
}

/** Moves a layer `by` places in drawing order (+1 is one place higher, drawn later). */
export function moveLayer(layers: MapLayerInput[], layerId: string, by: number): MapLayerInput[] {
  const from = layers.findIndex((layer) => layer.layerId === layerId);
  if (from < 0) return layers;
  const to = Math.max(0, Math.min(layers.length - 1, from + by));
  if (to === from) return layers;
  const next = [...layers];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved as MapLayerInput);
  return next;
}

/** Moves a layer to drawing-order index `to`. */
export function moveLayerTo(layers: MapLayerInput[], layerId: string, to: number): MapLayerInput[] {
  const from = layers.findIndex((layer) => layer.layerId === layerId);
  return from < 0 ? layers : moveLayer(layers, layerId, to - from);
}

/** New layers go on top, in the order given, with the default style, visible and opaque. */
export function addLayers(layers: MapLayerInput[], layerIds: string[]): MapLayerInput[] {
  const present = new Set(layers.map((layer) => layer.layerId));
  const added = layerIds
    .filter((id) => !present.has(id))
    .map((layerId) => ({ layerId, styleId: null, visible: true, opacity: 1 }));
  return [...layers, ...added];
}

const round = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** A camera as a saved view, rounded and kept inside the API's limits. */
export function viewFromCamera(camera: {
  lng: number;
  lat: number;
  zoom: number;
  bearing: number;
  pitch: number;
}): MapView {
  // Wrap longitude and bearing into −180..180.
  const wrap = (value: number) => ((((value + 180) % 360) + 360) % 360) - 180;
  return {
    center: [round(wrap(camera.lng), 6), round(clamp(camera.lat, -85.06, 85.06), 6)],
    zoom: round(clamp(camera.zoom, 0, 24), 2),
    bearing: round(wrap(camera.bearing), 1),
    pitch: round(clamp(camera.pitch, 0, 85), 1),
  };
}

export type Extent = [number, number, number, number];

/** The union of the layers' extents (WGS84 west, south, east, north), or null when none is known. */
export function unionExtent(layers: Pick<Layer, "extent">[]): Extent | null {
  let union: Extent | null = null;
  for (const { extent } of layers) {
    if (extent?.length !== 4 || !extent.every(Number.isFinite)) continue;
    const [w, s, e, n] = extent;
    union = union
      ? [Math.min(union[0], w), Math.min(union[1], s), Math.max(union[2], e), Math.max(union[3], n)]
      : [w, s, e, n];
  }
  if (!union) return null;
  const [w, s, e, n] = union;
  return [
    clamp(w, -180, 180),
    clamp(s, -85.05, 85.05),
    clamp(e, -180, 180),
    clamp(n, -85.05, 85.05),
  ];
}

export function describeView(view: MapView | null): string {
  if (!view) return "Fits the layers";
  const [lng, lat] = view.center;
  const parts = [`${lat.toFixed(4)}, ${lng.toFixed(4)}`, `zoom ${view.zoom}`];
  if (view.bearing !== 0) parts.push(`bearing ${view.bearing}°`);
  if (view.pitch !== 0) parts.push(`pitch ${view.pitch}°`);
  return parts.join(" · ");
}

/**
 * The `?basemap=` of the editor's style request: none while the draft keeps the
 * saved basemap (the server already resolves it), else the draft's choice,
 * with "instance default" spelled as the default basemap's id.
 */
export function basemapParam(
  draft: Pick<MapDraft, "basemapId" | "noBasemap">,
  saved: Pick<MapDraft, "basemapId" | "noBasemap">,
  defaultBasemapId: string | undefined,
): string | null {
  if (basemapValue(draft) === basemapValue(saved)) return null;
  if (draft.noBasemap) return "none";
  return draft.basemapId ?? defaultBasemapId ?? null;
}

export function mapStyleUrl(slug: string, basemap: string | null): string {
  const path = `/pub/maps/${encodeURIComponent(slug)}/style.json`;
  return basemap === null ? path : `${path}?basemap=${encodeURIComponent(basemap)}`;
}
