/**
 * Pictures on maps' pages (D-203): sent by whoever may edit the map, named by its
 * design, and shown to whoever may read the map. Checked as the catalogue's are
 * (D-199); each has a name of its own that is never used again (rule 7).
 *
 * A row is written before its object, so that no object is unknown. What no design,
 * no draft and no version (D-217) names for a day is deleted, by karta-app's own clean-up: the worker
 * needs no rights to designs and drafts.
 */
import { randomUUID } from "node:crypto";
import { DESIGN_LIMITS, PICTURE_NAME } from "@karta/job-types/map-design";
import { eq, sql } from "drizzle-orm";
import { type CatalogueImage, IMAGE_EXTENSIONS } from "../catalogue/images.js";
import { matchesType, thumbnailType } from "../catalogue/thumbnails.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { Storage } from "../storage/types.js";
import { assertRoom, type StorageLimit } from "../uploads/limit.js";
import { pictureNamesSql } from "./keep-version.js";
import { type MapActor, type MapService, mapToWorkOn, mayWorkOn } from "./service.js";

export const MAX_MAP_IMAGE_BYTES = 2 * 1024 * 1024;
/** Sent to one map and not cleaned up yet: more than a design may use, for trying things out. */
const MOST_IMAGES = 2 * DESIGN_LIMITS.pictures;
/** Nothing names it for this long: undo and open tabs may bring it back until then. */
const GRACE = sql`interval '1 day'`;

/** Relative to the storage prefix (rule 5). */
export const mapImageKey = (name: string): string => `map-images/${name}`;

export const mapImageTooLarge = () =>
  new ApiError(413, "image_too_large", "The picture is larger than 2 MB.");

export const mapImageNotFound = () =>
  new ApiError(404, "image_not_found", "This map has no such picture.");

export interface MapImageService {
  /** Stores a picture for whoever may edit the map; answers its name. */
  add(
    mapId: string,
    contentType: string | undefined,
    bytes: Uint8Array,
    actor: MapActor,
  ): Promise<string>;
  /** One that was sent to the map, or that its design, a draft or a version of it names. */
  ofMap(mapId: string, name: string, actor: MapActor): Promise<CatalogueImage>;
  /** Deletes those that nothing has named for a day. */
  deleteUnused(): Promise<number>;
}

/** The stored picture; null for a name that is none, or an object that is gone. */
export async function openMapImage(
  storage: Pick<Storage, "get">,
  name: string,
): Promise<CatalogueImage | null> {
  const extension = PICTURE_NAME.exec(name)?.[1];
  const type = Object.entries(IMAGE_EXTENSIONS).find(([, e]) => e === extension)?.[0];
  if (!type) return null;
  const object = await storage.get(mapImageKey(name));
  return object && { body: object.body, type, length: object.contentLength };
}

/** The names in every design, draft and version. */
const NAMED = sql`
  select ${pictureNamesSql(sql`doc`)}
  from (
    select design as doc from ${schema.maps} where design is not null
    union all
    select doc -> 'design' from ${schema.mapDrafts} where doc is not null
  ) docs
  union all
  select unnest(pictures) from ${schema.mapVersions}`;

/**
 * The pictures in a map's places: all that were sent to it, but for those that only
 * its versions name. Nobody could make room among them.
 */
const placesTaken = (mapId: string) => sql<{ count: number }>`
  select count(*)::int as count from ${schema.mapImages} i
  where i.map_id = ${mapId}::uuid and (
    not exists (select 1 from ${schema.mapVersions} v where v.map_id = i.map_id and i.name = any(v.pictures))
    or exists (select 1 from ${schema.maps} m
      where m.id = i.map_id and position(i.name in m.design::text) > 0)
    or exists (select 1 from ${schema.mapDrafts} d
      where d.map_id = i.map_id and position(i.name in (d.doc -> 'design')::text) > 0))`;

export function createMapImageService(
  db: Db,
  storage: Pick<Storage, "get" | "put" | "delete">,
  maps: Pick<MapService, "get">,
  limit: StorageLimit,
): MapImageService {
  return {
    async add(mapId, contentType, bytes, actor) {
      const type = thumbnailType(contentType);
      if (bytes.byteLength > MAX_MAP_IMAGE_BYTES) throw mapImageTooLarge();
      if (!type || !matchesType(bytes, type)) {
        throw new ApiError(
          400,
          "invalid_image",
          "Send a PNG, JPEG or WebP image as the body, with the matching Content-Type.",
        );
      }
      await mapToWorkOn(maps, mapId, actor);
      const name = `${randomUUID()}.${IMAGE_EXTENSIONS[type]}`;
      await transact(db, async (tx) => {
        // Locked, so that two at once can't both take the last place.
        const [map] = await tx
          .select({ id: schema.maps.id })
          .from(schema.maps)
          .where(eq(schema.maps.id, mapId))
          .for("key share");
        if (!map) throw new ApiError(404, "map_not_found", `No map with id ${mapId}.`);
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`karta.map_images:${mapId}`}::text, 0))`,
        );
        const { rows } = await tx.execute<{ count: number }>(placesTaken(mapId));
        if ((rows[0]?.count ?? 0) >= MOST_IMAGES) {
          throw new ApiError(
            409,
            "too_many_images",
            `A map can use ${DESIGN_LIMITS.pictures} pictures. Those it no longer uses are deleted after a day.`,
          );
        }
        await tx
          .insert(schema.mapImages)
          .values({ name, mapId, createdBy: actor.id, size: bytes.byteLength });
        await assertRoom(tx, limit, {
          userId: actor.id,
          adding: bytes.byteLength,
          reader: "self",
        });
      });
      // If this fails, nothing names the row and the clean-up deletes it.
      await storage.put(mapImageKey(name), bytes, { contentType: type });
      return name;
    },

    async ofMap(mapId, name, actor) {
      const map = await maps.get(mapId, actor);
      if (!PICTURE_NAME.test(name)) throw mapImageNotFound();
      // An unsaved picture is only for those who may see drafts.
      const drafts = mayWorkOn(map, actor)
        ? sql`or exists (select 1 from ${schema.mapDrafts} d
            where d.map_id = ${map.id}::uuid and position(${name} in (d.doc -> 'design')::text) > 0)
          or exists (select 1 from ${schema.mapImages} i
            where i.map_id = ${map.id}::uuid and i.name = ${name})
          or exists (select 1 from ${schema.mapVersions} v
            where v.map_id = ${map.id}::uuid and ${name} = any(v.pictures))`
        : sql``;
      const { rows } = await db.execute<{ named: boolean }>(sql`
        select exists (select 1 from ${schema.maps} m
          where m.id = ${map.id}::uuid and position(${name} in m.design::text) > 0) ${drafts} as named`);
      const image = rows[0]?.named ? await openMapImage(storage, name) : null;
      if (!image) throw mapImageNotFound();
      return image;
    },

    async deleteUnused() {
      await db.execute(sql`
        with named(name) as (${NAMED})
        update ${schema.mapImages} i
        set unused_since = case when n.name is null then now() end
        from ${schema.mapImages} j left join (select distinct name from named) n on n.name = j.name
        where i.name = j.name and (i.unused_since is null) = (n.name is null)`);
      const old = await db
        .select({ name: schema.mapImages.name })
        .from(schema.mapImages)
        .where(sql`${schema.mapImages.unusedSince} < now() - ${GRACE}`)
        .limit(1000);
      let deleted = 0;
      for (const { name } of old) {
        await storage.delete(mapImageKey(name));
        await db.delete(schema.mapImages).where(eq(schema.mapImages.name, name));
        deleted++;
      }
      return deleted;
    },
  };
}
