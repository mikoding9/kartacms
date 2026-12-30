/**
 * Reading a map's assembled style for the viewer: fetching it, the metadata
 * for the header and layer switcher, the "fit" target, and visibility changes.
 * Pure helpers, apart from the fetch, so they are tested without MapLibre.
 */
import type { LayerInteraction, MapDesign } from "@karta/job-types/map-page";
import type { StyleSpecification } from "maplibre-gl";
import type { StyleLayer } from "../api/types.ts";
import { type AttachmentHint, readAttachmentHint } from "../attachments/popupFeature.ts";
import { APP_NAME } from "../brand/name.ts";
import type { FieldView } from "../fields/format.ts";
import { deriveLegend, readLegendSettings } from "../legend/derive.ts";
import type { Legend, LegendSettings } from "../legend/types.ts";
import { tokenHeader } from "../map/transformRequest.ts";
import type { FilterFields } from "../page/data/filterMap.ts";

/** kartaCMS's sources and style layers are namespaced `karta:` (D-068). */
export const KARTA_PREFIX = "karta:";

/** One map layer, from `metadata["karta:layers"]`. */
export interface ViewerLayer {
  layerId: string;
  slug: string;
  title: string;
  /** The style layers that draw it, e.g. `karta:parks:fill`. */
  styleLayerIds: string[];
  visible: boolean;
  /** How the popup shows the attributes that have settings (D-158). */
  fields: FieldView[];
  /** The attribute whose value heads the popup. */
  popupTitle: string | null;
  /** The drawn style's own legend settings (D-161). */
  legend: LegendSettings | null;
  /** The group it stands in (D-174). */
  group: string | null;
  /** Set where the features may have photos and files, for the popup to ask (D-186). */
  attachments: AttachmentHint | null;
  /** What a click and the pointer do (D-206); null: a popup with the fields. */
  interaction: LayerInteraction | null;
}

/** A group's heading in the layer list, from `metadata["karta:groups"]`. */
export interface ViewerGroup {
  id: string;
  title: string;
  /** Starts folded. */
  folded: boolean;
}

export interface ViewerMeta {
  /** What the map needs to filter by itself (D-213), by layer id. */
  filterFields: FilterFields;
  title: string;
  /** The map's slug, for its search; null in a style without one. */
  mapSlug: string | null;
  description: string | null;
  /** What the operator says beside the map (D-208). */
  note: string | null;
  layers: ViewerLayer[];
  groups: ViewerGroup[];
  /** What the search box offers (D-134, D-135); both false in a style without them. */
  search: { features: boolean; places: boolean };
  /** How the page looks (D-202); null: as a map without a design. */
  design: MapDesign | null;
  /** What a picture's name follows. */
  images: string | null;
  /** To choose from, the map's own first; empty for no choice. */
  basemaps: { id: string; name: string }[];
  /** The one drawn. */
  basemap: string | null;
}

type Metadata = Record<string, unknown>;

const isObject = (value: unknown): value is Metadata =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isField = (value: unknown): value is FieldView =>
  isObject(value) && typeof value.name === "string" && typeof value.kind === "string";

function readLayer(value: unknown): ViewerLayer | null {
  if (!isObject(value)) return null;
  const { layerId, slug, title, styleLayerIds, visible, fields, popupTitle, legend, group } = value;
  if (typeof slug !== "string" || !Array.isArray(styleLayerIds)) return null;
  return {
    layerId: typeof layerId === "string" ? layerId : slug,
    slug,
    title: typeof title === "string" && title !== "" ? title : slug,
    styleLayerIds: styleLayerIds.filter((id): id is string => typeof id === "string"),
    visible: visible !== false,
    fields: Array.isArray(fields) ? fields.filter(isField) : [],
    popupTitle: typeof popupTitle === "string" ? popupTitle : null,
    legend: readLegendSettings(legend),
    group: typeof group === "string" ? group : null,
    attachments: readAttachmentHint(value.attachments),
    interaction: isObject(value.interaction) ? (value.interaction as LayerInteraction) : null,
  };
}

const isGroup = (value: unknown): value is Metadata & { id: string; title: string } =>
  isObject(value) && typeof value.id === "string" && typeof value.title === "string";

const isBasemap = (value: unknown): value is { id: string; name: string } =>
  isObject(value) && typeof value.id === "string" && typeof value.name === "string";

/** A group with its layers, top first. */
export interface LayerGroupEntry {
  group: ViewerGroup;
  layers: ViewerLayer[];
}

/** The layer list, top first. A layer whose group is unknown stands alone. */
export function layerList(
  meta: Pick<ViewerMeta, "layers" | "groups">,
): (ViewerLayer | LayerGroupEntry)[] {
  const list: (ViewerLayer | LayerGroupEntry)[] = [];
  for (const layer of [...meta.layers].reverse()) {
    const group = meta.groups.find((entry) => entry.id === layer.group);
    const last = list.at(-1);
    if (!group) list.push(layer);
    else if (last && "layers" in last && last.group.id === group.id) last.layers.push(layer);
    else list.push({ group, layers: [layer] });
  }
  return list;
}

/** Checked by the server when it was saved; of another version nothing is known. */
function readDesign(value: unknown): MapDesign | null {
  return isObject(value) && value.version === 1 ? (value as unknown as MapDesign) : null;
}

/** The title, description and layers of an assembled map style; unknown shapes are skipped. */
export function readViewerMeta(style: Pick<StyleSpecification, "name" | "metadata">): ViewerMeta {
  const metadata = isObject(style.metadata) ? style.metadata : {};
  const description = metadata["karta:description"];
  const mapSlug = metadata["karta:mapSlug"];
  const layers = Array.isArray(metadata["karta:layers"]) ? metadata["karta:layers"] : [];
  const groups = Array.isArray(metadata["karta:groups"]) ? metadata["karta:groups"] : [];
  const search = isObject(metadata["karta:search"]) ? metadata["karta:search"] : {};
  const filterFields = metadata["karta:filterFields"];
  return {
    // Our own server's, as the design is.
    filterFields: isObject(filterFields) ? (filterFields as FilterFields) : {},
    title: typeof style.name === "string" && style.name !== "" ? style.name : "Map",
    mapSlug: typeof mapSlug === "string" && mapSlug !== "" ? mapSlug : null,
    description: typeof description === "string" && description.trim() !== "" ? description : null,
    note: typeof metadata["karta:note"] === "string" ? metadata["karta:note"] : null,
    layers: layers.map(readLayer).filter((layer): layer is ViewerLayer => layer !== null),
    groups: groups
      .filter(isGroup)
      .map(({ id, title, folded }) => ({ id, title, folded: folded === true })),
    search: {
      features: search.features === true && typeof mapSlug === "string",
      places: search.places === true,
    },
    design: readDesign(metadata["karta:design"]),
    images: typeof metadata["karta:images"] === "string" ? metadata["karta:images"] : null,
    basemaps: Array.isArray(metadata["karta:basemaps"])
      ? metadata["karta:basemaps"].filter(isBasemap)
      : [],
    basemap: typeof metadata["karta:basemap"] === "string" ? metadata["karta:basemap"] : null,
  };
}

export type StyleResult =
  | { kind: "ok"; style: StyleSpecification }
  /** 401, 403 or 404: unknown, private without a key, or a key that no longer works. */
  | { kind: "unavailable" }
  | { kind: "failed"; message: string };

export const mapStyleUrl = (slug: string) => `/pub/maps/${encodeURIComponent(slug)}/style.json`;

/** For another basemap than the map's own, which the visitor chose (D-203). */
const basemapQuery = (id: string | null) => (id ? `?basemap=${encodeURIComponent(id)}` : "");

/** GET the map's style, anonymously or with the map token. Never sends cookies. */
export async function fetchMapStyle(
  slug: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
  basemap: string | null = null,
): Promise<StyleResult> {
  const url = mapStyleUrl(slug) + basemapQuery(basemap);
  const result = await fetchStyle(
    url,
    { credentials: "omit", headers: tokenHeader(url, token) },
    fetchImpl,
  );
  if (result.kind !== "refused") return result;
  return [401, 403, 404].includes(result.status) ? { kind: "unavailable" } : failed(result.status);
}

/** What `karta:draft` says of a draft's style (D-207). */
export interface DraftNote {
  unsaved: boolean;
  /** Layers of the public map that visitors don't get, by title. */
  closed: string[];
  /** How many layers the reader doesn't get themselves. */
  hidden: number;
  /** An earlier version of the map (D-217), not a draft. */
  kept: { name: string | null; createdAt: string } | null;
}

export function readDraftNote(style: Pick<StyleSpecification, "metadata">): DraftNote | null {
  const note = isObject(style.metadata) ? style.metadata["karta:draft"] : null;
  if (!isObject(note)) return null;
  const { kept } = note;
  return {
    unsaved: note.unsaved === true,
    closed: Array.isArray(note.closed) ? note.closed.filter((t) => typeof t === "string") : [],
    hidden: typeof note.hidden === "number" ? note.hidden : 0,
    kept:
      isObject(kept) && typeof kept.createdAt === "string"
        ? { name: typeof kept.name === "string" ? kept.name : null, createdAt: kept.createdAt }
        : null,
  };
}

/** GET the style of a draft, with the session. */
export async function fetchDraftStyle(
  id: string,
  fetchImpl: typeof fetch,
  basemap: string | null = null,
): Promise<
  Exclude<StyleResult, { kind: "unavailable" }> | { kind: "signed-out" | "gone" | "unreadable" }
> {
  const result = await fetchStyle(
    `/api/map-drafts/${encodeURIComponent(id)}/style.json${basemapQuery(basemap)}`,
    { credentials: "same-origin", cache: "no-store" },
    fetchImpl,
  );
  if (result.kind !== "refused") return result;
  if (result.status === 401) return { kind: "signed-out" };
  // An earlier version with a design that this server can't read (D-217): it stays so.
  if (result.status === 422) return { kind: "unreadable" };
  return result.status === 404 ? { kind: "gone" } : failed(result.status);
}

const failed = (status: number) => ({
  kind: "failed" as const,
  message: `The server answered with an error (${status}). Try again in a moment.`,
});

async function fetchStyle(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Exclude<StyleResult, { kind: "unavailable" }> | { kind: "refused"; status: number }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: { accept: "application/json", ...init.headers },
    });
  } catch {
    return { kind: "failed", message: `${APP_NAME} cannot be reached. Check your connection.` };
  }
  if (!response.ok) {
    // Not read, but ended: browsers keep an answer open, with its connection, until then.
    // A private map refuses the first request of each visit.
    await response.body?.cancel().catch(() => {});
    return { kind: "refused", status: response.status };
  }
  const style = (await response.json().catch(() => null)) as StyleSpecification | null;
  if (!isObject(style) || !Array.isArray(style.layers) || !isObject(style.sources)) {
    return {
      kind: "failed",
      message:
        "The server's answer could not be read. Try again in a moment. If it goes on, tell whoever runs this site.",
    };
  }
  return { kind: "ok", style };
}

export type Bounds = [number, number, number, number];

export type FitTarget =
  | { kind: "camera"; center: [number, number]; zoom: number; bearing: number; pitch: number }
  | { kind: "bounds"; bounds: Bounds }
  | null;

/** The union of the kartaCMS sources' `bounds` (west, south, east, north), or null. */
export function kartaBounds(style: Pick<StyleSpecification, "sources">): Bounds | null {
  let result: Bounds | null = null;
  for (const [id, source] of Object.entries(style.sources ?? {})) {
    if (!id.startsWith(KARTA_PREFIX)) continue;
    const bounds = (source as { bounds?: unknown }).bounds;
    if (
      !Array.isArray(bounds) ||
      bounds.length !== 4 ||
      !bounds.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      continue;
    }
    const [w, s, e, n] = bounds as Bounds;
    result = result
      ? [
          Math.min(result[0], w),
          Math.min(result[1], s),
          Math.max(result[2], e),
          Math.max(result[3], n),
        ]
      : [w, s, e, n];
  }
  return result;
}

/**
 * Where "fit" goes: the style's own camera, which the server sets to the map's
 * saved view or, without one, to a fit of the layers' extent (D-068). A style
 * without a camera falls back to the layers' bounds.
 */
export function fitTarget(
  style: Pick<StyleSpecification, "center" | "zoom" | "bearing" | "pitch" | "sources">,
): FitTarget {
  const center = style.center;
  if (
    Array.isArray(center) &&
    center.length >= 2 &&
    typeof center[0] === "number" &&
    typeof center[1] === "number" &&
    typeof style.zoom === "number"
  ) {
    return {
      kind: "camera",
      center: [center[0], center[1]],
      zoom: style.zoom,
      bearing: style.bearing ?? 0,
      pitch: style.pitch ?? 0,
    };
  }
  const bounds = kartaBounds(style);
  return bounds ? { kind: "bounds", bounds } : null;
}

/** A layer's legend, from the style layers that draw it (D-160). They carry the layer's opacity already. */
export function layerLegend(
  style: Pick<StyleSpecification, "layers" | "sources">,
  layer: ViewerLayer,
): Legend | null {
  const ids = new Set(layer.styleLayerIds);
  const source = style.sources?.[`${KARTA_PREFIX}${layer.slug}`] as { blueFactor?: unknown };
  const step = source?.blueFactor;
  return deriveLegend({
    layers: style.layers.filter((item) => ids.has(item.id)) as unknown as StyleLayer[],
    idPrefix: `${KARTA_PREFIX}${layer.slug}:`,
    settings: layer.legend,
    fields: layer.fields,
    switchedOff: !layer.visible,
    // A data raster's values differ by at least one step of the blue channel (D-104).
    valueStep: typeof step === "number" ? step : undefined,
  });
}

/** The layout changes that show or hide one map layer. */
export function visibilityChanges(
  layer: ViewerLayer,
  visible: boolean,
): { id: string; value: "visible" | "none" }[] {
  return layer.styleLayerIds.map((id) => ({ id, value: visible ? "visible" : "none" }));
}

/** The map layer a style layer belongs to, for the popup's heading. */
export function layerOfStyleLayer(
  layers: readonly ViewerLayer[],
  styleLayerId: string,
): ViewerLayer | undefined {
  return layers.find((layer) => layer.styleLayerIds.includes(styleLayerId));
}
