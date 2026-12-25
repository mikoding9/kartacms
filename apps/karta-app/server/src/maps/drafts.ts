/**
 * Drafts of maps (D-207): what someone changed in the editor and hasn't saved,
 * kept on the server so that closing the tab loses nothing and a preview can
 * follow along. One per map and person.
 *
 * - Whoever may edit the map may read any draft of it, and writes their own.
 *   That is asked again each time: a right that is taken away counts at once.
 * - A write names the version it follows, so that of two tabs of one person
 *   neither overwrites the other unseen (409 draft_changed).
 * - NOTIFY carries only the draft's id and version, or the editor's camera,
 *   which is not kept: a payload may be 8000 bytes at most.
 */
import type { MapDesign } from "@karta/job-types/map-design";
import { and, eq, lt, sql } from "drizzle-orm";
import type { CachedMap, CachedMapLayer, CatalogSnapshot } from "../catalog/cache.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { translateFilter } from "./arrange.js";
import { DRAFTS_CHANNEL, type DraftEvent } from "./draft-events.js";
import { type MapActor, type MapLayerInput, type MapService, mayWorkOn } from "./service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Drafts nobody touched for this long are deleted. */
export const DRAFT_DAYS = 30;

/** What the editor has on its table: as a save takes it, but it needn't be fit to save yet. */
export interface MapDraftDoc {
  slug: string;
  title: string;
  description: string | null;
  keywords: string[];
  basemapId: string | null;
  noBasemap: boolean;
  view: schema.MapView | null;
  layers: MapLayerInput[];
  groups: schema.MapGroup[];
  /** Absent: the saved one. */
  design?: MapDesign | null | undefined;
}

export interface MapDraftJson {
  id: string;
  mapId: string;
  /** The map's revision the changes started from. */
  baseRevision: number;
  version: number;
  /** Null: nothing is unsaved. */
  doc: MapDraftDoc | null;
  updatedAt: Date;
}

export interface NewDraft {
  /** The version it follows; null when there was none. */
  version: number | null;
  baseRevision: number;
  doc: MapDraftDoc | null;
}

export interface MapDraftService {
  /** One's own draft of the map, or null. */
  mine(mapId: string, actor: MapActor): Promise<MapDraftJson | null>;
  put(mapId: string, draft: NewDraft, actor: MapActor): Promise<MapDraftJson>;
  /** Any draft, for its preview. 404 unless the actor may edit its map. */
  get(id: string, actor: MapActor): Promise<MapDraftJson>;
  /** Tells open previews where the editor looks. Only for one's own draft. */
  camera(id: string, view: schema.MapView, actor: MapActor): Promise<void>;
  /** Deletes drafts that nobody touched for `DRAFT_DAYS`. */
  deleteOld(): Promise<number>;
}

const draftNotFound = () =>
  new ApiError(404, "draft_not_found", "No such preview, or you may not edit its map.");
const draftChanged = () =>
  new ApiError(409, "draft_changed", "You changed this map in another tab or browser.");

const toJson = (row: typeof schema.mapDrafts.$inferSelect): MapDraftJson => ({
  id: row.id,
  mapId: row.mapId,
  baseRevision: row.baseRevision,
  version: row.version,
  doc: row.doc as MapDraftDoc | null,
  updatedAt: row.updatedAt,
});

export function createMapDraftService(db: Db, maps: Pick<MapService, "get">): MapDraftService {
  /** 404 for a map they can't read, 403 for one they may not change. */
  async function checkMap(mapId: string, actor: MapActor): Promise<void> {
    if (!mayWorkOn(await maps.get(mapId, actor), actor)) {
      throw new ApiError(403, "map_not_editable", "You can't change this map.");
    }
  }

  async function find(id: string, actor: MapActor): Promise<typeof schema.mapDrafts.$inferSelect> {
    if (!UUID.test(id)) throw draftNotFound();
    const [row] = await db.select().from(schema.mapDrafts).where(eq(schema.mapDrafts.id, id));
    if (!row) throw draftNotFound();
    try {
      await checkMap(row.mapId, actor);
    } catch (e) {
      // The same for each reason, so that an address tells nothing.
      if (e instanceof ApiError) throw draftNotFound();
      throw e;
    }
    return row;
  }

  const own = (mapId: string, actor: MapActor) =>
    and(eq(schema.mapDrafts.mapId, mapId), eq(schema.mapDrafts.userId, actor.id));

  return {
    async mine(mapId, actor) {
      await checkMap(mapId, actor);
      const [row] = await db.select().from(schema.mapDrafts).where(own(mapId, actor));
      return row ? toJson(row) : null;
    },

    async put(mapId, { version, baseRevision, doc }, actor) {
      await checkMap(mapId, actor);
      const values = { baseRevision, doc: doc as Record<string, unknown> | null };
      return transact(db, async (tx) => {
        const [row] =
          version === null
            ? await tx
                .insert(schema.mapDrafts)
                .values({ mapId, userId: actor.id, ...values })
                .onConflictDoNothing()
                .returning()
            : await tx
                .update(schema.mapDrafts)
                .set({ ...values, version: version + 1, updatedAt: new Date() })
                .where(and(own(mapId, actor), eq(schema.mapDrafts.version, version)))
                .returning();
        if (!row) throw draftChanged();
        await notify(tx, { draft: row.id, version: row.version });
        return toJson(row);
      });
    },

    get: async (id, actor) => toJson(await find(id, actor)),

    async camera(id, view, actor) {
      const row = await find(id, actor);
      if (row.userId !== actor.id) throw draftNotFound();
      await notify(db, { draft: id, camera: view });
    },

    async deleteOld() {
      const { rowCount } = await db
        .delete(schema.mapDrafts)
        .where(lt(schema.mapDrafts.updatedAt, sql`now() - make_interval(days => ${DRAFT_DAYS})`));
      return rowCount ?? 0;
    },
  };
}

async function notify(tx: Pick<Db, "execute">, event: DraftEvent): Promise<void> {
  await tx.execute(sql`select pg_notify(${DRAFTS_CHANNEL}, ${JSON.stringify(event)})`);
}

/**
 * The draft as a map to draw. Who may read it stays with the saved map: its
 * visibility, shares and opened layers are the saved ones.
 */
export function drawnDraft(
  doc: MapDraftDoc,
  saved: CachedMap,
  snapshot: Pick<CatalogSnapshot, "layersById">,
): CachedMap {
  const layers = doc.layers.map(({ filter: rule, ...item }): CachedMapLayer => {
    const layer = snapshot.layersById.get(item.layerId);
    if (!rule || !layer) return { ...item, filter: null };
    const result = translateFilter(rule, layer);
    return { ...item, filter: result.ok ? { rule, expression: result.expression } : "invalid" };
  });
  return {
    ...saved,
    title: doc.title.trim() || "Untitled map",
    description: doc.description?.trim() || null,
    basemapId: doc.basemapId,
    noBasemap: doc.noBasemap,
    view: doc.view,
    groups: doc.groups,
    design: doc.design === undefined ? saved.design : doc.design,
    layers,
  };
}
