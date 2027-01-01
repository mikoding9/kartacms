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
 *
 * How much the whole installation may store (D-263): `KARTA_STORAGE_MAX_BYTES`. The same
 * files count, those of admins and of people who are gone too, and both limits hold
 * where both are set. It is checked after the person's, under one lock for everyone,
 * and what comes late may take LATE_FACTOR times that limit as well.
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
  /** For the whole installation (D-263): `KARTA_STORAGE_MAX_BYTES`. */
  storageMaxBytes?: number | undefined;
}

/** Whose files: one person's, those of each person who has any, or all there are. */
type Whose = string | "each" | "all";

/** What the bytes that count are, as the metrics and the panel name them. */
export const KINDS = ["uploads", "attachments", "map_pictures", "made_layers"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * Everything that counts: rows of `person`, `kind` and `size`; for all, one row for each
 * table, with no person.
 *
 * An import's row corrects what its zip counts as an upload, so it can be negative.
 *
 * An aborted upload has no file. One whose job failed still has. An attachment counts
 * as long as its row is there: a refused one goes a day later.
 */
function countedSql(whose: Whose): SQL {
  const of = (column: SQL) =>
    whose === "all"
      ? sql`true`
      : whose === "each"
        ? sql`${column} is not null`
        : sql`${column} = ${whose}::uuid`;
  // For all, each table is added up by itself: PostgreSQL then reads the large ones with
  // several workers, which it doesn't do for rows that pass through the union one by one.
  const row = (person: SQL, kind: Kind, size: SQL) =>
    whose === "all"
      ? sql`null::uuid as person, ${sql.raw(`'${kind}'`)} as kind, coalesce(sum(${size}), 0) as size`
      : sql`${person} as person, ${sql.raw(`'${kind}'`)} as kind, ${size} as size`;
  return sql`
      select ${row(sql`u.counts_for`, "uploads", sql`u.size`)} from ${schema.uploads} u
      where ${of(sql`u.counts_for`)} and u.status <> 'aborted'
      union all
      select ${row(sql`a.created_by`, "attachments", sql`a.size`)} from ${schema.attachments} a
      where ${of(sql`a.created_by`)}
      union all
      select ${row(sql`p.created_by`, "map_pictures", sql`p.size`)} from ${schema.mapImages} p
      where ${of(sql`p.created_by`)}
      union all
      select ${row(sql`r.owner_id`, "made_layers", sql`r.bytes`)} from ${schema.recipes} r
      where ${of(sql`r.owner_id`)}
      union all
      select ${row(sql`k.owner_id`, "made_layers", sql`k.bytes`)} from ${schema.keptLayers} k
      where ${of(sql`k.owner_id`)}
      union all
      select ${row(
        sql`i.created_by`,
        "uploads",
        sql`greatest(zip.size - added.size, coming.size) - zip.size`,
      )}
      from ${schema.attachmentImports} i
      left join ${schema.uploads} z on z.id = i.upload_id and z.status <> 'aborted'
      cross join lateral (select coalesce(z.size, 0) as size) zip
      cross join lateral (
        select coalesce(sum(a.size), 0) as size from ${schema.attachments} a
        where a.import_id = i.id) added
      cross join lateral (
        select coalesce(sum(f.size), 0) as size from ${schema.attachmentImportFiles} f
        where f.import_id = i.id and i.status = 'importing' and f.status = 'matched') coming
      where ${of(sql`i.created_by`)} and (z.id is not null or i.status = 'importing')`;
}

/** What each person uses: rows of `person` and `bytes`, without those who use nothing. */
function usedSql(userId?: string): SQL {
  return sql`
    select person, sum(size)::float8 as bytes from (${countedSql(userId ?? "each")}
    ) counted group by person`;
}

/**
 * What the whole installation uses (D-263): the same files, of admins and of nobody too,
 * as one number.
 */
const installationUsedSql = (): SQL =>
  sql`(select coalesce(sum(size), 0)::float8 from (${countedSql("all")}) counted)`;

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

/** What the whole installation uses, in bytes (D-263). */
export async function installationUsed(tx: DbOrTx): Promise<number> {
  const { rows } = await tx.execute<{ bytes: number }>(
    sql`select ${installationUsedSql()} as bytes`,
  );
  return rows[0]?.bytes ?? 0;
}

/** The same by what it is; every kind is there. */
export async function installationUsedByKind(tx: DbOrTx): Promise<Record<Kind, number>> {
  const { rows } = await tx.execute<{ kind: Kind; bytes: number }>(sql`
    select kind, sum(size)::float8 as bytes from (${countedSql("all")}) counted group by kind`);
  const found = new Map(rows.map(({ kind, bytes }) => [kind, bytes]));
  return Object.fromEntries(KINDS.map((kind) => [kind, found.get(kind) ?? 0])) as Record<
    Kind,
    number
  >;
}

/**
 * For whom a refusal is written: the person themselves, someone else, or whoever manages
 * the layer of a schedule or of a recipe.
 */
export type Reader = "self" | "other" | "schedule" | "recipe";

/** As the panel writes sizes (`web/src/fields/bytes.ts`): "512 B", "1.5 KB", "200 MB". */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.floor(bytes))} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0).replace(/\.0$/, "")} ${units[unit]}`;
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

/**
 * 409 installation_storage_limit when the whole installation has too much (D-263). The
 * same for everyone: what an installation uses is no secret among its people.
 */
export function installationRefusal(
  room: Room,
  adding: number,
  reader: Reader,
  /** `data`: what a layer made from others would hold, where no file is sent. */
  thing: "file" | "data" = "file",
): ApiError | undefined {
  const { limit } = room;
  const late = room.used <= limit;
  if (late && room.used + room.late <= LATE_FACTOR * limit) return undefined;
  const used = room.used - adding;
  const what =
    thing === "data"
      ? "The new data does not fit"
      : {
          self: "This file does not fit",
          other: "This file does not fit",
          schedule: "The file does not fit",
          recipe: "The new data does not fit",
        }[reader];
  const left = limit - used;
  const makeRoom = "Deleting files that are no longer needed makes room.";
  // Full only when nothing is left: otherwise a smaller file still fits, and the words say so.
  const over =
    left > 0
      ? `${what}: the installation has ${sizeText(left)} left of its ${sizeText(limit)}. ${makeRoom}`
      : `${what}: the installation is full. All its people together can store ${sizeText(limit)}. ${makeRoom}`;
  return new ApiError(
    409,
    "installation_storage_limit",
    late ? `Files that were deleted a moment ago ${wait}` : over,
    { limit, used },
  );
}

/** What a person and the installation may store and do; a part is left out where no limit holds. */
export interface Rooms {
  person?: Room;
  installation?: Room;
}

/** Why `adding` more bytes than the rooms say are used is too much, if it is. */
export function refusalOf(rooms: Rooms, adding: number, reader: Reader): ApiError | undefined {
  const more = (room: Room) => ({ ...room, used: room.used + adding });
  return (
    (rooms.person && refusal(more(rooms.person), adding, reader)) ??
    (rooms.installation && installationRefusal(more(rooms.installation), adding, reader))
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
  if (limit !== undefined && userId !== null) {
    // Its own statement: the sum below then sees what the one before has committed.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`karta.storage:${userId}`}::text, 0))`,
    );
    const now = agreed ? { used: await used(tx, userId), late: 0 } : await usedAndLate(tx, userId);
    const refused = refusal({ limit, ...now }, adding, reader);
    if (refused) throw refused;
  }
  await assertInstallationRoom(tx, storage, { adding, reader, agreed });
}

/**
 * The same for the whole installation (D-263), after the person's: one lock for everyone,
 * taken only where the setting is on, and held from here to the end of the transaction.
 * That is the sum below and the commit, so those who send files at the same moment wait
 * for each other for that long and no longer.
 */
async function assertInstallationRoom(
  tx: DbOrTx,
  { storageMaxBytes: limit }: StorageLimit,
  { adding, reader, agreed }: { adding: number; reader: Reader; agreed: boolean },
): Promise<void> {
  if (limit === undefined) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('karta.storage', 0))`);
  const now = agreed
    ? { used: await installationUsed(tx), late: 0 }
    : await installationUsedAndLate(tx);
  const refused = installationRefusal({ limit, ...now }, adding, reader);
  if (refused) throw refused;
}

/** In one statement: a file that is deleted meanwhile is in one of the two. */
async function usedAndLate(tx: DbOrTx, userId: string): Promise<{ used: number; late: number }> {
  const { rows } = await tx.execute<{ used: number; late: number }>(sql`
    select coalesce((select bytes from (${usedSql(userId)}) u), 0)::float8 as used,
      ${lateSql(userId)} as late`);
  return rows[0] ?? { used: 0, late: 0 };
}

async function installationUsedAndLate(tx: DbOrTx): Promise<{ used: number; late: number }> {
  const { rows } = await tx.execute<{ used: number; late: number }>(
    sql`select ${installationUsedSql()} as used, ${lateSql()} as late`,
  );
  return rows[0] ?? { used: 0, late: 0 };
}

/**
 * Before a download of unknown size, or a layer that is made: what is used now, without a
 * lock. Undefined where no limit holds.
 */
export async function roomsOf(
  tx: DbOrTx,
  storage: StorageLimit,
  userId: string | null,
): Promise<Rooms | undefined> {
  const limit = await limitOf(tx, userId, storage);
  const rooms: Rooms = {};
  if (limit !== undefined && userId !== null) {
    rooms.person = { limit, ...(await usedAndLate(tx, userId)) };
  }
  if (storage.storageMaxBytes !== undefined) {
    rooms.installation = {
      limit: storage.storageMaxBytes,
      ...(await installationUsedAndLate(tx)),
    };
  }
  return rooms.person || rooms.installation ? rooms : undefined;
}
