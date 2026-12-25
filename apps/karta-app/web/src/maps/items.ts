/**
 * The map editor's list (D-174): layers and groups of layers, top first, as the
 * panel shows them. As a tree, a group's layers can't come apart. `layersOf` and
 * `groupsOf` give what the API takes: the layers bottom first, each with its
 * group, and the groups that hold a layer.
 */
import type { MapGroup, MapLayerInput } from "../api/types.ts";

export type LayerItem = { kind: "layer"; layer: MapLayerInput };
export type GroupItem = { kind: "group"; group: MapGroup; layers: MapLayerInput[] };
export type MapItem = LayerItem | GroupItem;

export const itemId = (item: MapItem) =>
  item.kind === "group" ? item.group.id : item.layer.layerId;

const single = (layer: MapLayerInput): LayerItem => ({
  kind: "layer",
  layer: { ...layer, groupId: null },
});

export function itemsFrom(
  layers: readonly MapLayerInput[],
  groups: readonly MapGroup[],
): MapItem[] {
  const items: MapItem[] = [];
  for (const given of [...layers].reverse()) {
    const { layerId, styleId, visible, opacity, groupId, filter, interaction } = given;
    const { style, below } = given;
    // Only what is sent: a map's layers hold more.
    const layer = {
      layerId,
      styleId,
      visible,
      opacity,
      groupId,
      filter,
      interaction,
      style,
      below,
    };
    const group = groups.find((entry) => entry.id === groupId);
    if (!group) {
      items.push(single(layer));
      continue;
    }
    const open = items.find((item) => item.kind === "group" && item.group.id === group.id);
    if (open?.kind === "group") open.layers.push(layer);
    else items.push({ kind: "group", group, layers: [layer] });
  }
  return items;
}

/** Bottom first, as the API orders them. */
export const layersOf = (items: readonly MapItem[]): MapLayerInput[] =>
  items
    .flatMap((item) =>
      item.kind === "group"
        ? item.layers.map((layer) => ({ ...layer, groupId: item.group.id }))
        : [item.layer],
    )
    .reverse();

/** The groups that hold a layer: an empty one isn't saved. By id, as their order means nothing. */
export const groupsOf = (items: readonly MapItem[]): MapGroup[] =>
  items
    .flatMap((item) => (item.kind === "group" && item.layers.length > 0 ? [item.group] : []))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

export const allGroups = (items: readonly MapItem[]): MapGroup[] =>
  items.flatMap((item) => (item.kind === "group" ? [item.group] : []));

/** Where a layer or group is: its place in the list, or in the group at that place. */
interface Place {
  top: number;
  /** Null for something in the list itself. */
  inner: number | null;
}

function placeOf(items: readonly MapItem[], id: string): Place | null {
  for (const [top, item] of items.entries()) {
    if (itemId(item) === id) return { top, inner: null };
    if (item.kind !== "group") continue;
    const inner = item.layers.findIndex((layer) => layer.layerId === id);
    if (inner >= 0) return { top, inner };
  }
  return null;
}

/** The group a layer is in, or null. */
export function groupOf(items: readonly MapItem[], layerId: string): MapGroup | null {
  const place = placeOf(items, layerId);
  const item = place && place.inner !== null ? items[place.top] : undefined;
  return item?.kind === "group" ? item.group : null;
}

/** Takes a layer out of its group or the list; the group stays, even empty. */
function without(items: readonly MapItem[], layerId: string): MapItem[] {
  return items.flatMap((item): MapItem[] => {
    if (item.kind === "layer") return item.layer.layerId === layerId ? [] : [item];
    return item.layers.some((layer) => layer.layerId === layerId)
      ? [{ ...item, layers: item.layers.filter((layer) => layer.layerId !== layerId) }]
      : [item];
  });
}

function layerAt(items: readonly MapItem[], id: string): MapLayerInput | null {
  for (const item of items) {
    const layers = item.kind === "group" ? item.layers : [item.layer];
    const found = layers.find((layer) => layer.layerId === id);
    if (found) return found;
  }
  return null;
}

/** Puts a layer into a group, at a position in it. */
function into(items: MapItem[], groupId: string, layer: MapLayerInput, at: number): MapItem[] {
  return items.map((item) =>
    item.kind === "group" && item.group.id === groupId
      ? { ...item, layers: item.layers.toSpliced(at, 0, { ...layer, groupId }) }
      : item,
  );
}

function shifted(items: readonly MapItem[], from: number, to: number): MapItem[] | null {
  const item = items[from];
  if (!item || from === to || to < 0 || to >= items.length) return null;
  return items.toSpliced(from, 1).toSpliced(to, 0, item);
}

/**
 * One place up (-1) or down (1). A layer walks through the open groups on its
 * way, and past folded ones; a group passes whole groups. Null at the end.
 */
export function stepItem(items: readonly MapItem[], id: string, by: -1 | 1): MapItem[] | null {
  const place = placeOf(items, id);
  if (!place) return null;
  const { top, inner } = place;
  const item = items[top] as MapItem;
  if (inner !== null && item.kind === "group") {
    const layer = item.layers[inner] as MapLayerInput;
    const rest = without(items, id);
    const to = inner + by;
    return to >= 0 && to < item.layers.length
      ? into(rest, item.group.id, layer, to)
      : rest.toSpliced(by < 0 ? top : top + 1, 0, single(layer));
  }
  const next = items[top + by];
  if (item.kind === "layer" && next?.kind === "group" && !next.group.folded) {
    return into(without(items, id), next.group.id, item.layer, by < 0 ? next.layers.length : 0);
  }
  return shifted(items, top, top + by);
}

/**
 * Drops a layer or group on another row. A layer takes the place of the layer it
 * is dropped on, in its group or not; on a group's heading it goes first in the
 * group. A group takes the place of what it is dropped on in the list.
 */
export function dropItem(
  items: readonly MapItem[],
  id: string,
  targetId: string,
): MapItem[] | null {
  const from = placeOf(items, id);
  const target = placeOf(items, targetId);
  if (!from || !target || id === targetId) return null;
  if (items[from.top]?.kind === "group" && from.inner === null) {
    return shifted(items, from.top, target.top);
  }
  const layer = layerAt(items, id);
  const over = items[target.top];
  if (!layer || !over) return null;
  const rest = without(items, id);
  if (over.kind === "group" && target.inner === null) return into(rest, over.group.id, layer, 0);
  // Below the row when it came from above it, as in one flat list.
  const down =
    from.top < target.top || (from.top === target.top && (from.inner ?? 0) < (target.inner ?? 0));
  const place = placeOf(rest, targetId);
  if (!place) return null;
  if (over.kind === "group") {
    return into(rest, over.group.id, layer, (place.inner ?? 0) + (down ? 1 : 0));
  }
  return rest.toSpliced(place.top + (down ? 1 : 0), 0, single(layer));
}

/**
 * Puts a layer in a group, or in none, moving it as little as the order allows:
 * to the group's near end, or just above the group it leaves. An empty group
 * comes to its first layer instead, so nothing is drawn in another order.
 */
export function setGroup(
  items: readonly MapItem[],
  layerId: string,
  groupId: string | null,
): MapItem[] {
  const from = placeOf(items, layerId);
  const layer = layerAt(items, layerId);
  if (!from || !layer || (groupOf(items, layerId)?.id ?? null) === groupId) return [...items];
  const rest = without(items, layerId);
  if (groupId === null) return rest.toSpliced(from.top, 0, single(layer));
  const to = placeOf(items, groupId);
  const group = to && items[to.top];
  if (!to || group?.kind !== "group") return [...items];
  if (group.layers.length > 0) {
    return into(rest, groupId, layer, from.top < to.top ? 0 : group.layers.length);
  }
  const filled: MapItem = { ...group, layers: [{ ...layer, groupId }] };
  // In the layer's place, or just above the group it leaves.
  return items
    .toSpliced(from.top, from.inner === null ? 1 : 0, filled)
    .flatMap((item) => (item === group ? [] : item === filled ? [item] : without([item], layerId)));
}

export const updateLayer = (
  items: readonly MapItem[],
  layerId: string,
  change: Partial<Omit<MapLayerInput, "layerId" | "groupId">>,
): MapItem[] => {
  const change1 = (layer: MapLayerInput) =>
    layer.layerId === layerId ? { ...layer, ...change } : layer;
  return items.map((item) =>
    item.kind === "group"
      ? { ...item, layers: item.layers.map(change1) }
      : { ...item, layer: change1(item.layer) },
  );
};

export const updateGroup = (
  items: readonly MapItem[],
  groupId: string,
  change: Partial<Omit<MapGroup, "id">>,
): MapItem[] =>
  items.map((item) =>
    item.kind === "group" && item.group.id === groupId
      ? { ...item, group: { ...item.group, ...change } }
      : item,
  );

export const removeLayer = without;

/** Takes the group away and leaves its layers where they are. */
export const removeGroup = (items: readonly MapItem[], groupId: string): MapItem[] =>
  items.flatMap((item) =>
    item.kind === "group" && item.group.id === groupId ? item.layers.map(single) : [item],
  );

/** New layers go on top, in the order given, with the default style, visible, opaque and whole. */
export function addLayers(items: readonly MapItem[], layerIds: readonly string[]): MapItem[] {
  const added = layerIds
    .filter((id) => !layerAt(items, id))
    .map((layerId) =>
      single({
        layerId,
        styleId: null,
        visible: true,
        opacity: 1,
        groupId: null,
        filter: null,
        interaction: null,
        style: null,
        below: null,
      }),
    );
  return [...added.reverse(), ...items];
}

export const addGroup = (items: readonly MapItem[], group: MapGroup): MapItem[] => [
  { kind: "group", group, layers: [] },
  ...items,
];

/** A random UUID; `crypto.randomUUID` is missing on plain http. */
export function newGroupId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** "to position 2 of 3 in Base", "out of Base, to position 1 of 4". */
export function describePlace(
  items: readonly MapItem[],
  id: string,
  before: MapGroup | null,
): string {
  const place = placeOf(items, id);
  const item = place && items[place.top];
  if (!place || !item) return "";
  if (place.inner !== null && item.kind === "group") {
    return `to position ${place.inner + 1} of ${item.layers.length} in ${item.group.title}`;
  }
  const left = before ? `out of ${before.title}, ` : "";
  return `${left}to position ${place.top + 1} of ${items.length}`;
}
