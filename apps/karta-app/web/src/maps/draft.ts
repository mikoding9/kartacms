/**
 * The map editor's draft (D-069): everything Save sends, kept in the browser
 * until then. The panel's list of layers and groups is `items` (items.ts), top
 * first; the API's layers are bottom first.
 */
import { type MapDesign, type PageBlock, safeAddress } from "@karta/job-types/map-page";
import type { KartaMap, Layer, MapSaveBody, MapView } from "../api/types.ts";
import { canonicalJson } from "../styles/spec.ts";
import { groupsOf, itemsFrom, layersOf, type MapItem } from "./items.ts";

export interface MapDraft {
  title: string;
  slug: string;
  description: string;
  /** Catalogue keywords (D-122), already normalized by the keywords field. */
  keywords: string[];
  basemapId: string | null;
  noBasemap: boolean;
  view: MapView | null;
  /** Top first. */
  items: MapItem[];
  /** How its page looks (D-202); null: as a map without a design. */
  design: MapDesign | null;
}

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_MAP_LAYERS = 100;
export const MAX_MAP_GROUPS = 50;
export const MAX_GROUP_TITLE = 100;

export function draftFromMap(map: KartaMap): MapDraft {
  return {
    title: map.title,
    slug: map.slug,
    description: map.description ?? "",
    keywords: map.keywords ?? [],
    basemapId: map.basemapId,
    noBasemap: map.noBasemap,
    view: map.view,
    items: itemsFrom(map.layers, map.groups),
    design: map.design ?? null,
  };
}

/** Compares what a save would send of them, so an empty group is no change. */
export const sameDraft = (a: MapDraft, b: MapDraft) => {
  const sent = ({ items, ...rest }: MapDraft) =>
    canonicalJson({ ...rest, layers: layersOf(items), groups: groupsOf(items) });
  return sent(a) === sent(b);
};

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
    layers: layersOf(draft.items),
    groups: groupsOf(draft.items).map((group) => ({ ...group, title: group.title.trim() })),
    design: draft.design,
  };
}

/** Where a block leads to; undefined for nowhere. */
const blockAddress = (block: PageBlock): string | undefined =>
  block.type === "picture"
    ? block.href
    : block.type === "button" && block.action.type === "link"
      ? block.action.href
      : undefined;

export interface DraftErrors {
  title?: string;
  slug?: string;
  description?: string;
  /** By group id. */
  groups?: Record<string, string>;
  /** By block id: an address that leads nowhere. */
  blocks?: Record<string, string>;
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
  const groups: Record<string, string> = {};
  for (const { id, title } of groupsOf(draft.items)) {
    if (title.trim() === "") groups[id] = "Give the group a title.";
    else if (title.trim().length > MAX_GROUP_TITLE)
      groups[id] = `At most ${MAX_GROUP_TITLE} characters.`;
  }
  if (Object.keys(groups).length > 0) errors.groups = groups;
  const blocks = Object.fromEntries(
    (draft.design?.panels ?? []).flatMap((panel) =>
      panel.blocks.flatMap((block) => {
        const address = blockAddress(block);
        return address === undefined || safeAddress(address)
          ? []
          : [[block.id, "Use an address such as https://example.org, /explore or #filter=…."]];
      }),
    ),
  );
  if (Object.keys(blocks).length > 0) errors.blocks = blocks;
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
 * with "instance default" spelled as the default basemap's id. Null for `saved`:
 * always the draft's choice.
 */
export function basemapParam(
  draft: Pick<MapDraft, "basemapId" | "noBasemap">,
  saved: Pick<MapDraft, "basemapId" | "noBasemap"> | null,
  defaultBasemapId: string | undefined,
): string | null {
  if (saved && basemapValue(draft) === basemapValue(saved)) return null;
  if (draft.noBasemap) return "none";
  return draft.basemapId ?? defaultBasemapId ?? null;
}

/** Without the map's changes to its basemap and scene (D-205), which the canvas makes itself. */
export function mapStyleUrl(slug: string, basemap: string | null): string {
  const path = `/pub/maps/${encodeURIComponent(slug)}/style.json?plain=true`;
  return basemap === null ? path : `${path}&basemap=${encodeURIComponent(basemap)}`;
}
