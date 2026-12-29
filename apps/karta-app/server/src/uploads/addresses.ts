/**
 * The addresses people were given to send a file to (D-196). One goes on working after its
 * upload or attachment was aborted or deleted, so a file can come back that nothing names.
 * Each is written down with its record, in the same transaction, whatever becomes of that.
 *
 * For uploads in parts there is none: storage ends their addresses with the upload.
 */
import { and, eq, isNull, not, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import { reason } from "../reason.js";
import type { Storage } from "../storage/types.js";

const s = schema.sendAddresses;

/** After an address has ended, a file on its way may still take this long, on a slow line. */
const ARRIVING_SECONDS = 20 * 60;
/** Then what came is deleted, and once more after this, for a connection held open. */
const AGAIN_SECONDS = 24 * 60 * 60;

export interface Address {
  key: string;
  userId: string;
  size: number;
  /** How long it works. */
  seconds: number;
}

/** Whether the person has so many addresses that the clean-up hasn't been to. */
export async function hasAddresses(tx: DbOrTx, userId: string, many: number): Promise<boolean> {
  const found = await tx
    .select({ key: s.storageKey })
    .from(s)
    .where(and(eq(s.countsFor, userId), isNull(s.cleanedAt)))
    .offset(many - 1)
    .limit(1);
  return found.length > 0;
}

export async function writeAddress(tx: DbOrTx, address: Address): Promise<void> {
  await tx.insert(s).values({
    storageKey: address.key,
    countsFor: address.userId,
    size: address.size,
    endsAt: sql`now() + make_interval(secs => ${address.seconds}::float8)`,
  });
}

/**
 * Whether a record still has the file; then the record counts, and whoever deletes it
 * deletes the file. `key` is a column of the query around it.
 */
const heldSql = (key: SQL): SQL => sql`(
  exists (select 1 from ${schema.uploads} hu
    where hu.storage_key = ${key} and hu.status <> 'aborted')
  or exists (select 1 from ${schema.attachments} ha where ha.original_key = ${key}))`;

/**
 * The bytes of files that may still come, or came, to the person's addresses beside those
 * that count as used, until the clean-up has looked for them:
 * - where the record is gone;
 * - for photos and zips also while it is there, as long as a file can come. The record lets
 *   go of the address by itself soon: a photo gets a new key, and a zip is deleted.
 *
 * Without a person: those of everyone and of nobody, for the installation's limit (D-263).
 */
export const lateSql = (userId?: string): SQL => sql`(
  select coalesce(sum(l.size), 0)::float8 from ${s} l
  where ${userId === undefined ? sql`true` : sql`l.counts_for = ${userId}::uuid`}
    and l.cleaned_at is null and (
    not ${heldSql(sql`l.storage_key`)}
    or (l.ends_at >= now() - make_interval(secs => ${ARRIVING_SECONDS}::float8)
      and not exists (select 1 from ${schema.uploads} lu
        where lu.storage_key = l.storage_key and not lu.for_attachments))))`;

/**
 * Deletes what came to addresses that have ended and whose record is gone, and again a day
 * later: how many it looked at. An address that a record holds is kept for that day too, as
 * the record can still be deleted.
 */
export async function cleanAddresses(
  db: Db,
  storage: Pick<Storage, "delete">,
  { signal, log }: { signal?: AbortSignal | undefined; log: (message: string) => void },
): Promise<number> {
  const before = (column: SQL, seconds: number) =>
    sql`${column} < now() - make_interval(secs => ${seconds}::float8)`;
  const held = heldSql(sql`${s}.storage_key`);
  await db.delete(s).where(and(isNull(s.cleanedAt), before(sql`${s.endsAt}`, AGAIN_SECONDS), held));
  const found = await db
    .select({ key: s.storageKey, cleanedAt: s.cleanedAt })
    .from(s)
    .where(
      or(
        and(isNull(s.cleanedAt), before(sql`${s.endsAt}`, ARRIVING_SECONDS), not(held)),
        before(sql`${s.cleanedAt}`, AGAIN_SECONDS),
      ),
    )
    .orderBy(s.endsAt);
  let count = 0;
  for (const { key, cleanedAt } of found) {
    if (signal?.aborted) break;
    try {
      // No lock: a key is used once, so no record gets it again.
      await storage.delete(key);
      if (cleanedAt) await db.delete(s).where(eq(s.storageKey, key));
      else await db.update(s).set({ cleanedAt: sql`now()` }).where(eq(s.storageKey, key));
      count++;
    } catch (e) {
      log(`Could not delete the late file ${key}; it is tried again later: ${reason(e)}`);
    }
  }
  return count;
}
