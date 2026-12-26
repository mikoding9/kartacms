/**
 * What a map was after each save (D-217). `keepVersion` runs in the transaction of
 * the change, under the map's lock; versions.ts lists, names and cleans up.
 *
 * The map is read and compared by PostgreSQL as JSON, so a version is what is
 * stored, whoever wrote it, and an unchanged map gets no second one.
 */
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import type { MapDraftDoc } from "./drafts.js";
import type { MapLayerJson } from "./service.js";

/** A layer as a version keeps it: what the map says of it, nothing of the layer itself. */
export type VersionLayer = Pick<
  MapLayerJson,
  | "layerId"
  | "styleId"
  | "visible"
  | "opacity"
  | "groupId"
  | "filter"
  | "interaction"
  | "style"
  | "below"
>;

/**
 * The map without its slug, which is the address of links and embeds, and without
 * all that decides who sees it: a restore can't change what isn't here.
 */
export interface MapVersionDoc extends Omit<MapDraftDoc, "slug" | "layers" | "design"> {
  layers: VersionLayer[];
  /** As stored then: read it with `readableDesign`. */
  design: MapDraftDoc["design"] | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The names of the pictures in a design, as rows. */
export const pictureNamesSql = (design: SQL | PgColumn): SQL => sql`
  (regexp_matches(${design}::text, '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.(?:png|jpg|webp)', 'g'))[1]`;

/** Newest first. Each save has a revision of its own; other changes only a time. */
export const NEWEST_FIRST = sql`revision desc, created_at desc, id desc`;

/** The map as a `MapVersionDoc`, in a query that has `maps` as `m`. */
const DOC = sql`jsonb_build_object(
  'title', m.title, 'description', m.description, 'keywords', to_jsonb(m.keywords),
  'basemapId', m.basemap_id, 'noBasemap', m.no_basemap, 'view', m.view, 'groups', m.groups,
  'design', m.design,
  'layers', coalesce((
    select jsonb_agg(jsonb_build_object(
      'layerId', l.layer_id, 'styleId', l.style_id, 'visible', l.visible, 'opacity', l.opacity,
      'groupId', l.group_id, 'filter', l.filter, 'interaction', l.interaction,
      'style', l.style, 'below', l.below) order by l.position)
    from ${schema.mapLayers} l where l.map_id = m.id), '[]'::jsonb))`;

/** Whether the map's newest version, if it has one, is the map as it is now. */
const UNCHANGED = sql`coalesce((
  select v.doc from ${schema.mapVersions} v where v.map_id = m.id
  order by ${NEWEST_FIRST} limit 1) = ${DOC}, false)`;

/**
 * Keeps the map as it is stored now, unless its newest version says the same. A
 * change calls it before writing, with nobody, for what happened outside the
 * editor since the last version; and after, with whoever made the change.
 */
export async function keepVersion(tx: DbOrTx, mapId: string, userId: string | null): Promise<void> {
  // Not now(), which stands still in a transaction: two versions may share a revision.
  await tx.execute(sql`
    insert into ${schema.mapVersions} (map_id, revision, user_id, doc, pictures, created_at)
    select m.id, m.revision, ${userId}::uuid, ${DOC},
      array(select distinct ${pictureNamesSql(sql`m.design`)}), clock_timestamp()
    from ${schema.maps} m where m.id = ${mapId}::uuid and not ${UNCHANGED}`);
}

/** The map's newest version when it is the map as it is now; null when something changed since. */
export async function currentVersionId(db: DbOrTx, mapId: string): Promise<string | null> {
  const { rows } = await db.execute<{ id: string | null }>(sql`
    select case when ${UNCHANGED} then (
      select v.id from ${schema.mapVersions} v where v.map_id = m.id
      order by ${NEWEST_FIRST} limit 1) end as id
    from ${schema.maps} m where m.id = ${mapId}::uuid`);
  return rows[0]?.id ?? null;
}

/** One version of the map; undefined for none, and for a version of another map. */
export async function versionOf(
  db: DbOrTx,
  mapId: string,
  versionId: string,
): Promise<
  (Omit<typeof schema.mapVersions.$inferSelect, "doc"> & { doc: MapVersionDoc }) | undefined
> {
  if (!UUID.test(mapId) || !UUID.test(versionId)) return undefined;
  const [row] = await db
    .select()
    .from(schema.mapVersions)
    .where(and(eq(schema.mapVersions.id, versionId), eq(schema.mapVersions.mapId, mapId)));
  return row && { ...row, doc: row.doc as unknown as MapVersionDoc };
}
