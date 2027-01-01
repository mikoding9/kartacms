/**
 * The layers a save puts on a map: whether they, their styles and their filters can
 * be stored (D-175, D-205), and storing them.
 */
import { asc, eq, inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice, notAChoiceMessage } from "../errors.js";
import { canonicalJson } from "../permissions/canonical.js";
import type { Layer } from "../registry/layers.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";
import { checkSpec } from "../styles/check.js";
import { hiddenFrom } from "./access.js";
import { checkFilter } from "./arrange.js";
import { MAX_MAP_LAYERS, type MapActor, type MapLayerInput, type Tx, UUID } from "./types.js";

/** Problems with a layer list that need no database: 400 duplicate_layer. */
export function checkLayerList(layerIds: readonly string[]): void {
  if (layerIds.length > MAX_MAP_LAYERS) {
    throw new ApiError(400, "invalid_body", `A map has at most ${MAX_MAP_LAYERS} layers.`);
  }
  const seen = new Set<string>();
  for (const id of layerIds) {
    if (seen.has(id)) {
      throw new ApiError(
        400,
        "duplicate_layer",
        "A layer is in this map twice. Remove one of them.",
        { id },
      );
    }
    seen.add(id);
  }
}

/** Whether a filter was sent back unchanged. One nested too deep to compare is not: its check refuses it. */
function sameFilter(stored: unknown, sent: unknown): boolean {
  try {
    return canonicalJson(stored) === canonicalJson(sent);
  } catch (e) {
    if (e instanceof RangeError) return false;
    throw e;
  }
}

/** Refuses a style that the layer couldn't be drawn with, and says which layer it is. */
export async function checkStyle(
  tx: Tx,
  pubBaseUrl: string,
  layer: Layer,
  style: LayerStyleSpec,
): Promise<void> {
  try {
    await checkSpec(tx, pubBaseUrl, layer, style);
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    throw new ApiError(e.status, e.code, `The style of “${layer.title}”: ${e.message}`, {
      layerId: layer.id,
    });
  }
}

/** Every layer exists (422 layer_not_found); every style is of its layer (422 style_not_found). */
export async function checkLayers(tx: Tx, layers: readonly MapLayerInput[]): Promise<void> {
  checkLayerList(layers.map((l) => l.layerId));
  const ids = layers.map((l) => l.layerId);
  const bad = ids.find((id) => !UUID.test(id));
  if (bad) throw notAChoice("layer", bad);
  if (ids.length > 0) {
    // A layer deleted after this check is caught by the foreign key.
    const found = await tx
      .select({ id: schema.layers.id })
      .from(schema.layers)
      .where(inArray(schema.layers.id, ids));
    const known = new Set(found.map((f) => f.id));
    const missing = ids.find((id) => !known.has(id));
    if (missing) throw notAChoice("layer", missing);
  }
  const withStyle = layers.filter((l) => l.styleId !== null);
  if (withStyle.length === 0) return;
  const badStyle = withStyle.find((l) => !UUID.test(l.styleId ?? ""));
  if (badStyle) {
    throw notAChoice("style", badStyle.styleId);
  }
  const styles = await tx
    .select({ id: schema.styles.id, layerId: schema.styles.layerId })
    .from(schema.styles)
    .where(
      inArray(
        schema.styles.id,
        withStyle.map((l) => l.styleId ?? ""),
      ),
    );
  const layerOf = new Map(styles.map((s) => [s.id, s.layerId]));
  for (const l of withStyle) {
    if (layerOf.get(l.styleId ?? "") !== l.layerId) {
      throw new ApiError(422, "style_not_found", notAChoiceMessage("style"), {
        id: l.styleId,
        layerId: l.layerId,
      });
    }
  }
}

export async function checkBasemap(tx: Tx, basemapId: string | null): Promise<void> {
  if (basemapId === null) return;
  const [found] = UUID.test(basemapId)
    ? await tx
        .select({ id: schema.basemaps.id })
        .from(schema.basemaps)
        .where(eq(schema.basemaps.id, basemapId))
    : [];
  if (!found) throw notAChoice("basemap", basemapId);
}

/**
 * The layers with the filters to store (D-175). A new or changed one is
 * checked; one sent back as it is stays, so that a map whose layer lost an
 * attribute can still be saved. A layer hidden from the actor keeps the one
 * it has, whatever was sent: they are told of none, and other readers would
 * suddenly see every row. Its popups and its own style are kept the same way, and
 * a new or changed style is checked like a layer's (D-205). Only for the layers
 * the map has or that they may add.
 */
export async function withChecked(
  tx: Tx,
  pubBaseUrl: string,
  mapId: string,
  layers: readonly MapLayerInput[],
  by: MapActor | undefined,
): Promise<MapLayerInput[]> {
  if (layers.length === 0) return [];
  const had = await tx
    .select({
      id: schema.layers.id,
      filter: schema.mapLayers.filter,
      interaction: schema.mapLayers.interaction,
      style: schema.mapLayers.style,
      hidden: hiddenFrom(by),
    })
    .from(schema.mapLayers)
    .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
    .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
    .where(eq(schema.mapLayers.mapId, mapId));
  const before = new Map(had.map((l) => [l.id, l]));
  const rows = await tx
    .select()
    .from(schema.layers)
    .where(
      inArray(
        schema.layers.id,
        layers.map((l) => l.layerId),
      ),
    )
    // A field being renamed or removed (D-178) holds the row: the filter is then
    // checked against the names it leaves, and a later change sees this one.
    .orderBy(asc(schema.layers.id))
    .for("key share");
  const byId = new Map(rows.map((l) => [l.id, l]));
  const out: MapLayerInput[] = [];
  for (const l of layers) {
    const stored = before.get(l.layerId);
    const layer = byId.get(l.layerId);
    if (stored?.hidden) {
      const { filter, interaction, style } = stored;
      out.push({ ...l, filter, interaction, style });
      continue;
    }
    if (l.style && layer && canonicalJson(l.style) !== canonicalJson(stored?.style ?? null)) {
      await checkStyle(tx, pubBaseUrl, layer, l.style);
    }
    if (!l.filter || !layer) {
      out.push({ ...l, filter: null });
      continue;
    }
    if (!stored?.filter || !sameFilter(stored.filter, l.filter)) {
      await checkFilter(tx, l.filter, layer);
    }
    out.push(l);
  }
  return out;
}

export async function writeLayers(tx: Tx, mapId: string, layers: readonly MapLayerInput[]) {
  await tx.delete(schema.mapLayers).where(eq(schema.mapLayers.mapId, mapId));
  if (layers.length === 0) return;
  await tx.insert(schema.mapLayers).values(
    layers.map((l, position) => ({
      mapId,
      layerId: l.layerId,
      styleId: l.styleId,
      visible: l.visible,
      opacity: l.opacity,
      groupId: l.groupId ?? null,
      filter: l.filter ?? null,
      interaction: l.interaction ?? null,
      style: l.style ?? null,
      below: l.below ?? null,
      position,
    })),
  );
}
