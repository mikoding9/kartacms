/**
 * Earlier versions of maps (D-217): listed, named and deleted (D-228) by whoever may
 * edit the map, asked again each time. keep-version.ts writes them; the map service
 * restores one.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import { refuseKey } from "../keys/use.js";
import { currentVersionId, NEWEST_FIRST, versionOf } from "./keep-version.js";
import { type MapActor, type MapService, mapToWorkOn, versionNotFound } from "./service.js";

/** What the clean-up leaves of each map's versions without a name. */
export const KEEP_NEWEST = 50;
export const KEEP_DAYS = 30;
export const MOST_UNNAMED = 500;

const PAGE = 50;

export interface MapVersionJson {
  id: string;
  name: string | null;
  createdAt: Date;
  /** Null: changed outside the editor, or by someone since deleted. */
  by: { id: string; name: string } | null;
  /** The newest version, while the map is still as it says. */
  current: boolean;
}

export interface MapVersionService {
  /** Newest first. */
  list(
    mapId: string,
    actor: MapActor,
    cursor?: string,
  ): Promise<{ versions: MapVersionJson[]; next: string | null }>;
  /** One with a name is kept; null takes the name away. */
  rename(
    mapId: string,
    versionId: string,
    name: string | null,
    actor: MapActor,
  ): Promise<MapVersionJson>;
  /**
   * Deletes one version (D-228), with or without a name; never the map as it is now.
   * Answers when it was kept, for the audit log. Its pictures are not touched here:
   * what nothing names any more goes with the clean-up of `images.ts`, a day later.
   */
  remove(mapId: string, versionId: string, actor: MapActor): Promise<{ createdAt: Date }>;
  /**
   * Deletes, of those without a name, what is neither among a map's newest
   * `KEEP_NEWEST` versions nor younger than `KEEP_DAYS`, and all beyond `MOST_UNNAMED`.
   */
  deleteOld(): Promise<number>;
}

/** The last version of a page: (revision, time to the microsecond, id). */
type Cursor = [number, string, string];

const encode = (cursor: Cursor): string =>
  Buffer.from(JSON.stringify(cursor)).toString("base64url");

function decode(text: string): Cursor {
  try {
    const value: unknown = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 3) {
      const [revision, at, id] = value;
      if (
        Number.isInteger(revision) &&
        Math.abs(revision) < 2 ** 31 &&
        typeof at === "string" &&
        /^\d{1,17}$/.test(at) &&
        typeof id === "string" &&
        /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
      ) {
        return [revision, at, id];
      }
    }
  } catch {
    // Not a cursor.
  }
  throw new ApiError(400, "invalid_cursor", "The cursor is not valid.");
}

const v = schema.mapVersions;
/** Microseconds since 1970: a Date would lose the last three digits. */
const MICROS = sql<string>`(extract(epoch from ${v.createdAt}) * 1000000)::bigint`;

export function createMapVersionService(db: Db, maps: Pick<MapService, "get">): MapVersionService {
  const fields = {
    id: v.id,
    name: v.name,
    createdAt: v.createdAt,
    userId: schema.users.id,
    userName: schema.users.name,
  };
  const toJson = (
    row: { id: string; name: string | null; createdAt: Date } & {
      userId: string | null;
      userName: string | null;
    },
    currentId: string | null,
  ): MapVersionJson => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    by: row.userId && row.userName !== null ? { id: row.userId, name: row.userName } : null,
    current: row.id === currentId,
  });

  return {
    async list(mapId, actor, cursor) {
      await mapToWorkOn(maps, mapId, actor);
      const after = cursor === undefined ? undefined : decode(cursor);
      const rows = await db
        .select({ ...fields, revision: v.revision, at: sql<string>`${MICROS}::text` })
        .from(v)
        .leftJoin(schema.users, eq(schema.users.id, v.userId))
        .where(
          and(
            eq(v.mapId, mapId),
            after &&
              sql`(${v.revision}, ${MICROS}, ${v.id}) < (${after[0]}::integer, ${after[1]}::bigint, ${after[2]}::uuid)`,
          ),
        )
        .orderBy(sql`${v.revision} desc, ${v.createdAt} desc, ${v.id} desc`)
        .limit(PAGE + 1);
      const shown = rows.slice(0, PAGE);
      const last = shown.at(-1);
      const currentId = await currentVersionId(db, mapId);
      return {
        versions: shown.map((row) => toJson(row, currentId)),
        next: rows.length > PAGE && last ? encode([last.revision, last.at, last.id]) : null,
      };
    },

    async rename(mapId, versionId, name, actor) {
      await mapToWorkOn(maps, mapId, actor);
      const found = await versionOf(db, mapId, versionId);
      const [saved] = found
        ? await db.update(v).set({ name }).where(eq(v.id, found.id)).returning({ id: v.id })
        : [];
      if (!saved) throw versionNotFound(versionId);
      const [row] = await db
        .select(fields)
        .from(v)
        .leftJoin(schema.users, eq(schema.users.id, v.userId))
        .where(eq(v.id, saved.id));
      if (!row) throw versionNotFound(versionId);
      return toJson(row, await currentVersionId(db, mapId));
    },

    async remove(mapId, versionId, actor) {
      refuseKey(actor);
      await mapToWorkOn(maps, mapId, actor);
      return transact(db, async (tx) => {
        // Locked as a save locks it: what is current can't change in between.
        const [map] = await tx
          .select({ id: schema.maps.id })
          .from(schema.maps)
          .where(eq(schema.maps.id, mapId))
          .for("update");
        if (!map) throw notThere("map", mapId);
        const found = await versionOf(tx, mapId, versionId);
        if (!found) throw versionNotFound(versionId);
        if (found.id === (await currentVersionId(tx, mapId))) {
          throw new ApiError(
            409,
            "version_current",
            "This version is the map as it is now, so it can't be deleted. Change the map and save it first.",
          );
        }
        await tx.delete(v).where(eq(v.id, found.id));
        return { createdAt: found.createdAt };
      });
    },

    async deleteOld() {
      // The name is looked at again: it may be given while this runs.
      const { rowCount } = await db.execute(sql`
        delete from ${v} old using (
          select id, name, created_at,
            row_number() over (partition by map_id order by ${NEWEST_FIRST}) as place,
            count(*) filter (where name is null) over (partition by map_id order by ${NEWEST_FIRST}) as unnamed
          from ${v}) ranked
        where old.id = ranked.id and old.name is null and ranked.name is null and (
          (ranked.place > ${KEEP_NEWEST} and ranked.created_at < now() - make_interval(days => ${KEEP_DAYS}))
          or ranked.unnamed > ${MOST_UNNAMED})`);
      return rowCount ?? 0;
    },
  };
}
