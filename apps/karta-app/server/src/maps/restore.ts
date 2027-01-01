/**
 * Going back to an earlier version of a map (D-217): which of its layers the map may
 * have now, and the save. keep-version.ts writes the versions, versions.ts lists them.
 */
import { asc, eq, inArray, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { refuseKey } from "../keys/use.js";
import { mayOpenLayerSql, mayReadLayerSql } from "../permissions/managed.js";
import type { Layer } from "../registry/layers.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";
import { activeKeys, checkPublishable, checkWithdrawable, hiddenFrom } from "./access.js";
import { groupsInUse } from "./arrange.js";
import { readableDesign } from "./design.js";
import { layersWouldOpen, versionNotFound, versionUnreadable } from "./errors.js";
import { keepVersion, type MapVersionDoc, type VersionLayer, versionOf } from "./keep-version.js";
import { checkStyle, writeLayers } from "./layers.js";
import { lockFor } from "./locks.js";
import { getIn } from "./read.js";
import { updateGrants } from "./shares.js";
import type { LeftOut, MapActor, MapOptions, MapRow, MapService, Tx } from "./types.js";

/**
 * The layers of a version that the map may have now, repaired where a style is
 * gone, and those of them that it then opens (D-217). Called with the map and
 * the layers locked.
 *
 * A map that shows its layers to others, being public or having a map key, gets
 * back only what is open already or what both its owner and the actor could open.
 * Any other gets what it has now or both may read. An owner who is gone has no say.
 */
async function restorable(
  tx: Tx,
  pubBaseUrl: string,
  map: MapRow,
  doc: MapVersionDoc,
  by: MapActor,
): Promise<{
  layers: VersionLayer[];
  openedLayerIds: string[];
  /** The private ones that others would read through the map, and don't now. */
  opening: { id: string; title: string }[];
  leftOut: Omit<LeftOut, "basemap">;
}> {
  const ids = doc.layers.map((l) => l.layerId);
  if (ids.length === 0) {
    return { layers: [], openedLayerIds: [], opening: [], leftOut: { layers: 0, styles: 0 } };
  }
  const both = (may: typeof mayOpenLayerSql) =>
    sql<boolean>`(${sql.join(
      [...new Set([by.id, map.ownerId ?? by.id])].map((id) => may(schema.layers.id, id)),
      sql` and `,
    )})`;
  const rows = await tx
    .select({
      layer: schema.layers,
      mayRead: both(mayReadLayerSql),
      mayOpen: both(mayOpenLayerSql),
    })
    .from(schema.layers)
    .where(inArray(schema.layers.id, ids));
  const known = new Map(rows.map((r) => [r.layer.id, r]));
  const now = await tx
    .select({
      layerId: schema.mapLayers.layerId,
      styleId: schema.mapLayers.styleId,
      filter: schema.mapLayers.filter,
      interaction: schema.mapLayers.interaction,
      style: schema.mapLayers.style,
      hidden: hiddenFrom(by),
    })
    .from(schema.mapLayers)
    .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
    .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
    .where(eq(schema.mapLayers.mapId, map.id));
  const present = new Map(now.map((l) => [l.layerId, l]));
  const isPublic = map.visibility === "public";
  const { rows: counted } = await tx.execute<{ keys: number }>(
    sql`select ${activeKeys(sql`${map.id}::uuid`)} as keys`,
  );
  const exposed = isPublic || (counted[0]?.keys ?? 0) > 0;
  const opened = new Set(map.openedLayerIds.filter((id) => present.has(id)));
  // As the tiles judge it, and as a save asks of an added layer.
  const unreadable = new Set(
    by.isAdmin ? [] : await by.unreadable(ids.filter((id) => !present.has(id))),
  );
  /** Whether others read it through the map now, by its being public or by a map key. */
  const shown = (id: string) => (isPublic ? opened.has(id) : present.has(id));
  const mayHave = (id: string): boolean => {
    const found = known.get(id);
    if (!found) return false;
    if (!exposed) return present.has(id) || (found.mayRead && !unreadable.has(id));
    return found.layer.visibility === "public" || shown(id) || found.mayOpen;
  };
  const kept = doc.layers.filter((l) => mayHave(l.layerId));
  const styleIds = kept.flatMap((l) => l.styleId ?? []);
  const styles =
    styleIds.length === 0
      ? []
      : await tx
          .select({ id: schema.styles.id, layerId: schema.styles.layerId })
          .from(schema.styles)
          .where(inArray(schema.styles.id, styleIds))
          .orderBy(asc(schema.styles.id))
          .for("key share");
  const styleOf = new Map(styles.map((s) => [s.id, s.layerId]));
  let badStyles = 0;
  const layers: VersionLayer[] = [];
  for (const l of kept) {
    const has = present.get(l.layerId);
    if (has?.hidden) {
      // As a save keeps them (`withChecked`): they are told of none.
      const { styleId, filter, interaction, style } = has;
      layers.push({ ...l, styleId, filter, interaction, style });
      continue;
    }
    const styleId = l.styleId && styleOf.get(l.styleId) === l.layerId ? l.styleId : null;
    const layer = known.get(l.layerId)?.layer;
    const style = l.style && layer && (await fits(tx, pubBaseUrl, layer, l.style)) ? l.style : null;
    if (styleId !== l.styleId || (l.style && !style)) badStyles++;
    // A filter that no longer fits stays: the map then shows nothing of the layer,
    // where without it people would see more rows than its author chose (D-175).
    layers.push({ ...l, styleId, style });
  }
  return {
    layers,
    openedLayerIds: isPublic
      ? layers
          .map((l) => l.layerId)
          .filter((id) => {
            const found = known.get(id);
            return opened.has(id) || (found?.layer.visibility !== "public" && found?.mayOpen);
          })
      : [],
    opening: exposed
      ? kept.flatMap(({ layerId }) => {
          const layer = known.get(layerId)?.layer;
          return layer && layer.visibility !== "public" && !shown(layerId)
            ? [{ id: layer.id, title: layer.title }]
            : [];
        })
      : [],
    leftOut: { layers: doc.layers.length - kept.length, styles: badStyles },
  };
}

/** Whether the layer can still be drawn with a style it once had. */
async function fits(
  tx: Tx,
  pubBaseUrl: string,
  layer: Layer,
  style: LayerStyleSpec,
): Promise<boolean> {
  try {
    await checkStyle(tx, pubBaseUrl, layer, style);
    return true;
  } catch (e) {
    if (e instanceof ApiError) return false;
    throw e;
  }
}

/** The method of the map service that restores a version. */
export function createMapRestore(
  db: Db,
  options: MapOptions & { pubBaseUrl: string },
): Pick<MapService, "restore"> {
  return {
    async restore(id, versionId, { revision, openLayers = [] }, actor) {
      refuseKey(actor);
      const { thumbnailId, ...restored } = await transact(db, async (tx) => {
        const version = await versionOf(tx, id, versionId);
        const { row: current, by = actor } = await lockFor(tx, id, actor, {
          layers: true,
          adding: version?.doc.layers.map((l) => l.layerId) ?? [],
        });
        // As for a save (`replace`).
        await checkWithdrawable(tx, current, by);
        if (current.visibility === "public" && !by.isAdmin) {
          await checkPublishable(tx, id, by, { opened: true });
        }
        if (!version) throw versionNotFound(versionId);
        if (current.revision !== revision) {
          throw new ApiError(
            409,
            "map_changed",
            "Someone else saved this map since you opened it.",
          );
        }
        const { doc } = version;
        if (!readableDesign(doc.design)) throw versionUnreadable();
        const { layers, openedLayerIds, opening, leftOut } = await restorable(
          tx,
          options.pubBaseUrl,
          current,
          doc,
          by,
        );
        if (opening.some((l) => !openLayers.includes(l.id))) throw layersWouldOpen(opening);
        const [basemap] =
          doc.basemapId === null
            ? []
            : await tx
                .select({ id: schema.basemaps.id })
                .from(schema.basemaps)
                .where(eq(schema.basemaps.id, doc.basemapId))
                .for("key share");
        await keepVersion(tx, id, null);
        await tx
          .update(schema.maps)
          .set({
            title: doc.title,
            description: doc.description,
            keywords: doc.keywords,
            basemapId: basemap?.id ?? null,
            noBasemap: doc.noBasemap,
            view: doc.view,
            groups: groupsInUse(doc.groups, layers),
            design: doc.design ?? null,
            openedLayerIds,
            // Who may see the picture is judged by the layers the map has now, and it
            // shows those it had before (`mapPictureHiddenSql`). A chosen one goes too
            // (D-230): that it was chosen is only what its sender said.
            thumbnailId: null,
            thumbnailType: null,
            thumbnailChosen: false,
            revision: sql`${schema.maps.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(schema.maps.id, id));
        await writeLayers(tx, id, layers);
        // Nothing counts as added, so the shares grant no layer they didn't (D-168).
        const layerIds = layers.map((l) => l.layerId);
        await updateGrants(tx, id, layerIds, [], false, undefined);
        await keepVersion(tx, id, by.id);
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return {
          map: await getIn(tx, id, by),
          leftOut: { ...leftOut, basemap: doc.basemapId !== null && !basemap },
          thumbnailId: current.thumbnailId,
        };
      });
      await options.dropThumbnail?.(thumbnailId);
      return restored;
    },
  };
}
