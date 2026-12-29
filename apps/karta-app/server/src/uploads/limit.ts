/**
 * How much each person may store (D-196): `KARTA_USER_STORAGE_MAX_BYTES`, one
 * number for everyone but admins, who have no limit.
 *
 * What counts is the original files that still exist:
 * - uploads by `counts_for`, those under way too, by their announced size;
 * - attachments by `created_by`, deleted ones too until the clean-up has
 *   removed them;
 * - pictures on maps' pages (D-203) by `created_by`, unused ones too until they are
 *   cleaned up;
 * - the tables of layers made from other layers (D-253), by the `owner_id` of the recipe,
 *   as they were last made: such a layer has no file. After "Keep as it is" they stay with
 *   that person, in `kept_layers`, until the layer goes or a file replaces its data;
 * - for an import of photos (D-190), beside the photos it has added: what is left of the
 *   zip's size, or the photos still to come when those are more. So an import takes from
 *   its start what it takes at most.
 *
 * A file can also come back after its upload or attachment was deleted, as long as its
 * address works. Such late files are not in what a person is shown to use, but together
 * with that they may take LATE_FACTOR times the limit at most.
 *
 * Other tables, tiles, exports and the smaller versions of photos don't: Karta makes
 * them, and their size is known only afterwards. Nor do thumbnails, of which each
 * layer and map has one, of at most 512 KiB.
 */
import { eq, type SQL, sql } from "drizzle-orm";
import { can } from "../auth/roles.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { type Address, hasAddresses, lateSql, writeAddress } from "./addresses.js";

/** So many times the limit for what is used and what may still come late, together. */
const LATE_FACTOR = 3;
/** So many addresses that aren't cleaned up a person may have: each costs time in the check. */
const MOST_ADDRESSES = 20_000;

/** What the services take: no limit when it is undefined. */
export interface StorageLimit {
  userStorageMaxBytes?: number | undefined;
}

/**
 * What each person uses: rows of `person` and `bytes`, without those who use nothing.
 *
 * An import's row corrects what its zip counts as an upload, so it can be negative.
 *
 * An aborted upload has no file. One whose job failed still has. An attachment counts
 * as long as its row is there: a refused one goes a day later.
 */
function usedSql(userId?: string): SQL {
  const of = (column: SQL) =>
    userId === undefined ? sql`${column} is not null` : sql`${column} = ${userId}::uuid`;
  return sql`
    select person, sum(size)::float8 as bytes from (
      select u.counts_for as person, u.size from ${schema.uploads} u
      where ${of(sql`u.counts_for`)} and u.status <> 'aborted'
      union all
      select a.created_by, a.size from ${schema.attachments} a
      where ${of(sql`a.created_by`)}
      union all
      select p.created_by, p.size from ${schema.mapImages} p
      where ${of(sql`p.created_by`)}
      union all
      select r.owner_id, r.bytes from ${schema.recipes} r
      where ${of(sql`r.owner_id`)}
      union all
      select k.owner_id, k.bytes from ${schema.keptLayers} k
      where ${of(sql`k.owner_id`)}
      union all
      select i.created_by, greatest(zip.size - added.size, coming.size) - zip.size
      from ${schema.attachmentImports} i
      left join ${schema.uploads} z on z.id = i.upload_id and z.status <> 'aborted'
      cross join lateral (select coalesce(z.size, 0) as size) zip
      cross join lateral (
        select coalesce(sum(a.size), 0) as size from ${schema.attachments} a
        where a.import_id = i.id) added
      cross join lateral (
        select coalesce(sum(f.size), 0) as size from ${schema.attachmentImportFiles} f
        where f.import_id = i.id and i.status = 'importing' and f.status = 'matched') coming
      where ${of(sql`i.created_by`)} and (z.id is not null or i.status = 'importing')
    ) counted group by person`;
}

/** What a person may store and does; `late`: see above. */
export interface Room {
  limit: number;
  used: number;
  late: number;
}

/** The bytes that count for a person. */
export async function used(tx: DbOrTx, userId: string): Promise<number> {
  const { rows } = await tx.execute<{ bytes: number }>(usedSql(userId));
  return rows[0]?.bytes ?? 0;
}

/** The same for everyone who uses any, by their id. */
export async function usedByAll(tx: DbOrTx): Promise<Map<string, number>> {
  const { rows } = await tx.execute<{ person: string; bytes: number }>(usedSql());
  return new Map(rows.map(({ person, bytes }) => [person, bytes]));
}

/**
 * For whom a refusal is written: the person themselves, someone else, or whoever manages
 * the layer of a schedule or of a recipe.
 */
export type Reader = "self" | "other" | "schedule" | "recipe";

/** As the panel writes sizes. */
export function sizeText(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  const unit = bytes < 1 ? 0 : Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1);
  const value = bytes / 1024 ** unit;
  return `${Number(value.toFixed(unit > 0 && value < 10 ? 1 : 0))} ${units[unit]}`;
}

const wait = "still take room for a while. Try again in about an hour and a half.";
const LATE_FOR_SELF = `Files you deleted a moment ago ${wait}`;

/**
 * Writes down an address given out to send a file to. 409 storage_limit when the person has
 * very many already: for admins and without a limit too, since it keeps the server quick.
 */
export async function giveAddress(tx: DbOrTx, address: Address): Promise<void> {
  if (await hasAddresses(tx, address.userId, MOST_ADDRESSES)) {
    throw new ApiError(409, "storage_limit", LATE_FOR_SELF);
  }
  await writeAddress(tx, address);
}

/** 409 storage_limit when it is too much; `adding`, a part of `used`, is what is in question. */
export function refusal(room: Room, adding: number, reader: Reader): ApiError | undefined {
  const { limit } = room;
  const late = room.used <= limit;
  if (late && room.used + room.late <= LATE_FACTOR * limit) return undefined;
  const used = room.used - adding;
  const most = `Each person can store at most ${sizeText(limit)}.`;
  const lately = {
    self: LATE_FOR_SELF,
    other: `Files that the person it counts for deleted a moment ago ${wait}`,
    schedule: `Files that the person who set this schedule deleted a moment ago ${wait}`,
    recipe: `Files that the person whose rights the recipe uses deleted a moment ago ${wait}`,
  };
  const over = {
    self: `There is not enough room for this: you use ${sizeText(used)} of ${sizeText(limit)}. Delete files you no longer need, then try again.`,
    other: `There is not enough room for this in the storage of the person it counts for. ${most}`,
    schedule: `The file does not fit in the storage of the person who set this schedule. ${most}`,
    recipe: `The new data does not fit in the storage of the person whose rights the recipe uses. ${most}`,
  };
  // What someone else uses is theirs to know.
  return new ApiError(
    409,
    "storage_limit",
    (late ? lately : over)[reader],
    reader === "self" ? { limit, used } : { limit },
  );
}

/** The limit that holds for a person now, by their role in the database; undefined for none. */
export async function limitOf(
  tx: DbOrTx,
  userId: string | null,
  { userStorageMaxBytes }: StorageLimit,
): Promise<number | undefined> {
  if (userStorageMaxBytes === undefined || userId === null) return undefined;
  const [person] = await tx
    .select({ role: schema.users.role })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return person && !can(person, "administer") ? userStorageMaxBytes : undefined;
}

/**
 * 409 storage_limit when the person is over their limit with what the
 * transaction has written, or has too many late files; `adding` is how much of that is new or in question,
 * and is not in the `used` of the answer. `agreed`: the file was let in at its start, so
 * what may come late is no reason to refuse it now.
 *
 * Call it last: it takes a lock on the person until the transaction ends, so
 * that two at once can't both take the last room. Whoever holds it must wait
 * for no other lock.
 */
export async function assertRoom(
  tx: DbOrTx,
  storage: StorageLimit,
  {
    userId,
    adding,
    reader,
    agreed = false,
  }: { userId: string | null; adding: number; reader: Reader; agreed?: boolean },
): Promise<void> {
  const limit = await limitOf(tx, userId, storage);
  if (limit === undefined || userId === null) return;
  // Its own statement: the sum below then sees what the one before has committed.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`karta.storage:${userId}`}::text, 0))`,
  );
  const now = agreed ? { used: await used(tx, userId), late: 0 } : await usedAndLate(tx, userId);
  const refused = refusal({ limit, ...now }, adding, reader);
  if (refused) throw refused;
}

/** In one statement: a file that is deleted meanwhile is in one of the two. */
async function usedAndLate(tx: DbOrTx, userId: string): Promise<{ used: number; late: number }> {
  const { rows } = await tx.execute<{ used: number; late: number }>(sql`
    select coalesce((select bytes from (${usedSql(userId)}) u), 0)::float8 as used,
      ${lateSql(userId)} as late`);
  return rows[0] ?? { used: 0, late: 0 };
}

/** Before a download of unknown size; undefined for no limit. */
export async function roomOf(
  tx: DbOrTx,
  storage: StorageLimit,
  userId: string | null,
): Promise<Room | undefined> {
  const limit = await limitOf(tx, userId, storage);
  return limit === undefined || userId === null
    ? undefined
    : { limit, ...(await usedAndLate(tx, userId)) };
}
