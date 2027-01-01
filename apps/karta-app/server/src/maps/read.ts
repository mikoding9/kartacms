/**
 * Reading maps: one with its layers, the list, and where a layer is used. Each answer
 * holds only what the actor may see.
 */
import { blockFields } from "@karta/job-types/map-data";
import type { RowRule } from "@karta/job-types/row-rule";
import { and, asc, desc, eq, inArray, ne, not, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { notThere } from "../errors.js";
import {
  managesLayerSql,
  mapPictureHiddenSql,
  mapPublishableSql,
  notOpenedSql,
} from "../permissions/managed.js";
import { styleColumns, unknownFieldWarnings } from "../registry/columns.js";
import { activeKeys, hiddenFrom } from "./access.js";
import { groupsInUse, translateFilter } from "./arrange.js";
import { designFor } from "./closed.js";
import { mapNotFound } from "./errors.js";
import { readableBy } from "./readers.js";
import {
  type MapActor,
  type MapJson,
  type MapLayerJson,
  type MapService,
  type MapSummaryJson,
  type MapTeamJson,
  type Tx,
  UUID,
} from "./types.js";

const LISTED_TITLES = 5;

/** Why a stored filter can't be drawn on the layer as it is now; null when it can. */
function filterProblem(
  filter: RowRule,
  layer: Parameters<typeof translateFilter>[1],
): string | null {
  const result = translateFilter(filter, layer);
  return result.ok ? null : result.reason;
}

/** `page` reads the groups and the design too: they can be large, and a list has no use for them. */
async function summary(
  tx: Db | Tx,
  where: SQL | undefined,
  actor: MapActor | undefined,
  { page = false } = {},
) {
  const ofPage = <T>(column: T): T => (page ? column : (sql`null` as T));
  return tx
    .select({
      id: schema.maps.id,
      slug: schema.maps.slug,
      title: schema.maps.title,
      description: schema.maps.description,
      keywords: schema.maps.keywords,
      thumbnailId: schema.maps.thumbnailId,
      thumbnailChosen: schema.maps.thumbnailChosen,
      basemapId: schema.maps.basemapId,
      noBasemap: schema.maps.noBasemap,
      visibility: schema.maps.visibility,
      listed: schema.maps.listed,
      takenDown: schema.maps.takenDown,
      activeKeyCount: activeKeys(schema.maps.id),
      view: schema.maps.view,
      groups: ofPage(schema.maps.groups),
      design: ofPage(schema.maps.design),
      revision: schema.maps.revision,
      ownerId: schema.users.id,
      ownerName: schema.users.name,
      teams: sql<MapTeamJson[]>`coalesce((
        select json_agg(json_build_object('id', tm.id, 'name', tm.name, 'grants', mt.grants)
          order by tm.name, tm.id)
        from ${schema.mapTeams} mt join ${schema.teams} tm on tm.id = mt.team_id
        where mt.map_id = ${schema.maps.id}
      ), '[]'::json)`,
      publishable:
        !actor || actor.isAdmin
          ? sql<boolean>`true`
          : sql<boolean>`case when ${schema.maps.ownerId} = ${actor.id}::uuid
              then ${mapPublishableSql(schema.maps.id, actor.id)} else false end`,
      publishableWithoutClosed:
        !actor || actor.isAdmin
          ? sql<boolean>`true`
          : sql<boolean>`case when ${schema.maps.ownerId} = ${actor.id}::uuid
                and ${schema.maps.visibility} = 'public'
              then ${mapPublishableSql(schema.maps.id, actor.id, { opened: true })} else false end`,
      pictureHidden: !actor || actor.isAdmin ? sql<boolean>`false` : mapPictureHiddenSql(actor.id),
      createdAt: schema.maps.createdAt,
      updatedAt: schema.maps.updatedAt,
    })
    .from(schema.maps)
    .leftJoin(schema.users, eq(schema.users.id, schema.maps.ownerId))
    .where(where)
    .orderBy(desc(schema.maps.updatedAt), asc(schema.maps.id));
}

function toSummary(r: Awaited<ReturnType<typeof summary>>[number]): MapSummaryJson {
  // Only `owner` and `thumbnailUrl` go out (D-111); the groups and the design go with the layers.
  const {
    ownerId,
    ownerName,
    thumbnailId: stored,
    pictureHidden,
    groups: _,
    design: __,
    ...rest
  } = r;
  const thumbnailId = pictureHidden ? null : stored;
  return {
    ...rest,
    // Of the picture they can see: nothing is said of one that is kept from them.
    thumbnailChosen: thumbnailId !== null && rest.thumbnailChosen,
    thumbnailUrl: thumbnailId ? `/pub/thumbnails/${thumbnailId}` : null,
    panelThumbnailUrl: thumbnailId ? `/api/maps/${rest.id}/thumbnail?v=${thumbnailId}` : null,
    owner: ownerId && ownerName !== null ? { id: ownerId, name: ownerName } : null,
  };
}

/** A map's layers in order, for its owner or an admin: no title for one hidden from them. */
export async function namedLayers(tx: Db | Tx, mapId: string, actor: MapActor | undefined) {
  const rows = await tx
    .select({
      id: schema.layers.id,
      title: schema.layers.title,
      visibility: schema.layers.visibility,
      hidden: hiddenFrom(actor),
    })
    .from(schema.mapLayers)
    .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
    .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
    .where(eq(schema.mapLayers.mapId, mapId))
    .orderBy(asc(schema.mapLayers.position));
  return rows.map(({ hidden, title, ...l }) => ({ ...l, title: hidden ? null : title }));
}

/**
 * The map's layers as the actor may see them: one hidden from them is left out,
 * or for the map's owner listed without saying what it is.
 */
async function layersOf(
  tx: Db | Tx,
  mapId: string,
  actor: MapActor | undefined,
): Promise<MapLayerJson[]> {
  const chosen = alias(schema.styles, "chosen_style");
  const fallback = alias(schema.styles, "default_style");
  const rows = await tx
    .select({
      layerId: schema.mapLayers.layerId,
      styleId: schema.mapLayers.styleId,
      visible: schema.mapLayers.visible,
      opacity: schema.mapLayers.opacity,
      groupId: schema.mapLayers.groupId,
      filter: schema.mapLayers.filter,
      interaction: schema.mapLayers.interaction,
      style: schema.mapLayers.style,
      below: schema.mapLayers.below,
      attributes: schema.layers.attributes,
      primaryKey: schema.layers.primaryKey,
      sourceType: schema.layers.sourceType,
      slug: schema.layers.slug,
      title: schema.layers.title,
      geometryType: schema.layers.geometryType,
      kind: schema.layers.kind,
      layerVisibility: schema.layers.visibility,
      styleName: sql<string | null>`coalesce(${chosen.name}, ${fallback.name})`,
      closed: sql<boolean>`${schema.maps.visibility} = 'public' and ${notOpenedSql}`,
      hidden: hiddenFrom(actor),
      ownerId: schema.maps.ownerId,
    })
    .from(schema.mapLayers)
    .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
    .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
    .leftJoin(chosen, eq(chosen.id, schema.mapLayers.styleId))
    .leftJoin(fallback, eq(fallback.id, schema.layers.defaultStyleId))
    .where(eq(schema.mapLayers.mapId, mapId))
    .orderBy(asc(schema.mapLayers.position));
  return rows
    .filter((r) => !r.hidden || r.ownerId === actor?.id)
    .map((r) => ({
      layerId: r.layerId,
      styleId: r.styleId,
      visible: r.visible,
      opacity: r.opacity,
      groupId: r.groupId,
      filter: r.hidden ? null : r.filter,
      interaction: r.hidden ? null : r.interaction,
      style: r.hidden ? null : r.style,
      below: r.below,
      filterProblem: r.hidden || r.filter === null ? null : filterProblem(r.filter, r),
      closed: r.closed,
      layer: {
        id: r.layerId,
        slug: r.hidden ? null : r.slug,
        title: r.hidden ? null : r.title,
        geometryType: r.hidden ? null : r.geometryType,
        kind: r.hidden ? null : r.kind,
        visibility: r.layerVisibility,
      },
      styleName: r.hidden ? null : r.styleName,
    }));
}

export async function getIn(tx: Db | Tx, id: string, actor?: MapActor): Promise<MapJson> {
  if (!UUID.test(id)) throw mapNotFound(id);
  const [row] = await summary(tx, and(eq(schema.maps.id, id), readableBy(actor)), actor, {
    page: true,
  });
  if (!row) throw mapNotFound(id);
  const layers = await layersOf(tx, id, actor);
  return {
    ...toSummary(row),
    layers,
    groups: groupsInUse(row.groups, layers),
    design: await designFor(
      tx,
      row.design,
      actor && { id: actor.id, isAdmin: actor.isAdmin, owns: row.ownerId === actor.id },
      layers,
    ),
  };
}

/** The methods of the map service that only read. */
export function createMapReads(
  db: Db,
): Pick<MapService, "count" | "list" | "get" | "thumbnailOf" | "fieldWarnings" | "usingLayer"> {
  return {
    async count(actor) {
      return db.$count(schema.maps, readableBy(actor));
    },

    async list(actor) {
      const rows = await summary(db, readableBy(actor), actor);
      const counts = await db
        .select({ mapId: schema.mapLayers.mapId, n: sql<number>`count(*)::int` })
        .from(schema.mapLayers)
        .groupBy(schema.mapLayers.mapId);
      const titles = await db
        .select({
          mapId: schema.mapLayers.mapId,
          titles: sql<string[]>`(array_agg(${schema.layers.title}
            order by ${schema.mapLayers.position} desc))[1:${sql.raw(String(LISTED_TITLES))}]`,
        })
        .from(schema.mapLayers)
        .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
        .innerJoin(schema.maps, eq(schema.maps.id, schema.mapLayers.mapId))
        .where(and(readableBy(actor), not(hiddenFrom(actor))))
        .groupBy(schema.mapLayers.mapId);
      const titlesOf = new Map(titles.map((t) => [t.mapId, t.titles]));
      const basemaps = await db
        .select({
          id: schema.basemaps.id,
          name: schema.basemaps.name,
          isDefault: schema.basemaps.isDefault,
        })
        .from(schema.basemaps);
      const countOf = new Map(counts.map((c) => [c.mapId, c.n]));
      const nameOf = new Map(basemaps.map((b) => [b.id, b.name]));
      const defaultName = basemaps.find((b) => b.isDefault)?.name ?? null;
      return rows.map((r) => ({
        ...toSummary(r),
        layerCount: countOf.get(r.id) ?? 0,
        layerTitles: titlesOf.get(r.id) ?? [],
        basemapName: r.noBasemap
          ? null
          : r.basemapId
            ? (nameOf.get(r.basemapId) ?? defaultName)
            : defaultName,
      }));
    },

    get: (id, actor) => getIn(db, id, actor),

    async thumbnailOf(id, actor) {
      if (!UUID.test(id)) throw mapNotFound(id);
      const [row] = await db
        .select({
          id: schema.maps.thumbnailId,
          type: schema.maps.thumbnailType,
          hidden: !actor || actor.isAdmin ? sql<boolean>`false` : mapPictureHiddenSql(actor.id),
        })
        .from(schema.maps)
        .where(and(eq(schema.maps.id, id), readableBy(actor)));
      if (!row) throw mapNotFound(id);
      return row.id && row.type && !row.hidden ? { id: row.id, type: row.type } : null;
    },

    async fieldWarnings(map) {
      // A hidden layer has no title here, and its owner learns nothing of it (D-170).
      const seen = map.layers.filter((l) => l.layer.title !== null && l.layer.kind === "vector");
      if (seen.length === 0) return [];
      const rows = await db
        .select({ id: schema.layers.id, attributes: schema.layers.attributes })
        .from(schema.layers)
        .where(
          and(
            inArray(
              schema.layers.id,
              seen.map((l) => l.layerId),
            ),
            // Nobody knows the fields of a remote layer.
            ne(schema.layers.sourceType, "remote"),
          ),
        );
      const attributes = new Map(rows.map((r) => [r.id, r.attributes]));
      return seen.flatMap(({ layerId, layer, style }) => {
        const known = attributes.get(layerId);
        if (!known) return [];
        const read = new Set([...styleColumns(style), ...blockFields(map.design, layerId)]);
        return unknownFieldWarnings(read, known, `“${layer.title}”`);
      });
    },

    async usingLayer(layerId, actor) {
      const [layer] = UUID.test(layerId)
        ? await db
            .select({ id: schema.layers.id })
            .from(schema.layers)
            .where(
              and(
                eq(schema.layers.id, layerId),
                actor && !actor.isAdmin ? managesLayerSql(schema.layers.id, actor.id) : undefined,
              ),
            )
        : [];
      if (!layer) throw notThere("layer", layerId);
      const using = await db
        .select({
          id: schema.maps.id,
          slug: schema.maps.slug,
          title: schema.maps.title,
          ownerId: schema.maps.ownerId,
          opensLayer: sql<boolean>`${schema.maps.visibility} = 'public'
            and ${layerId}::uuid = any(${schema.maps.openedLayerIds})`,
          seen: sql<boolean>`${readableBy(actor) ?? sql`true`}`,
        })
        .from(schema.maps)
        .innerJoin(schema.mapLayers, eq(schema.mapLayers.mapId, schema.maps.id))
        .where(eq(schema.mapLayers.layerId, layerId))
        .orderBy(asc(schema.maps.title), asc(schema.maps.id));
      const maps = using
        .filter((m) => m.seen)
        .map(({ id, slug, title, ownerId, opensLayer }) => ({
          id,
          slug,
          title,
          // As the layer's delete decides (registry/layers.ts).
          blocksDelete: actor !== undefined && !actor.isAdmin && ownerId !== actor.id,
          opensLayer,
        }));
      return {
        maps,
        otherMaps: using.length - maps.length,
        otherOpening: using.filter((m) => !m.seen && m.opensLayer).length,
      };
    },
  };
}
