/**
 * The clean-up of uploads, a round at a time: abandoned ones (D-155), files that came
 * late (D-196), and those of schedules (D-176), of replaced data and of nothing (D-258).
 * One that fails is logged and tried again the next round.
 */
import { and, desc, eq, isNotNull, isNull, notInArray, or, type SQL, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { outer } from "../permissions/managed.js";
import { reason } from "../reason.js";
import { abortLocked } from "./abort.js";
import { cleanAddresses } from "./addresses.js";
import { deleteUpload } from "./delete.js";
import { UPLOAD_URLS_EXPIRED_MS } from "./files.js";
import { REPLACE_JOB_TYPES } from "./loads.js";
import type { UploadDeps, UploadService } from "./types.js";
import { earlierUpload, REPLACED_GRACE_SECONDS, replacedUpload, unusedUpload } from "./unused.js";

/** However often it is touched, an upload is over after this long (D-196). */
const PENDING_AT_MOST_MS = 7 * 24 * 60 * 60_000;
/** How long after an abort its late files are still looked for, and how often each process does. */
const LATE_FILE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const LATE_FILE_DELETES = 3;
/** Earlier files of replaced data that one round deletes at most. */
const REPLACED_PER_ROUND = 50;

const age = (ms: number) => sql`now() - make_interval(secs => ${ms / 1000}::float8)`;

/** The methods of the upload service that clean up. */
export function createUploadCleanUp(
  deps: UploadDeps,
): Pick<
  UploadService,
  | "abortAbandoned"
  | "deleteLateFiles"
  | "tidyScheduled"
  | "deleteLeftScheduled"
  | "deleteReplaced"
  | "deleteUnused"
> {
  const { db, storage, options, log, storageTransaction } = deps;
  /** Aborted uploads whose object this process deleted again, and how many times. */
  const lateDeletes = new Map<string, number>();

  /**
   * Deletes the files of `found` that still are what `still` says once their row is
   * locked, best effort: how many went. What is in use by then stays, without a word.
   */
  async function deleteFound(
    found: { id: string }[],
    still: SQL,
    signal: AbortSignal | undefined,
    said: (id: string) => string,
  ): Promise<number> {
    let count = 0;
    for (const { id } of found) {
      if (signal?.aborted) break;
      let spared = false;
      try {
        await deleteUpload(deps, id, null, {
          within: async (tx) => {
            const [row] = await tx
              .select({ id: schema.uploads.id })
              .from(schema.uploads)
              .where(and(eq(schema.uploads.id, id), still));
            spared = !row;
            if (spared) throw new Error("The file is needed again.");
          },
        });
        count++;
        log(said(id));
      } catch (e) {
        const expected = spared || (e instanceof ApiError && e.code === "upload_in_use");
        if (!expected) {
          log(`Could not delete upload ${id}; it is tried again later: ${reason(e)}`);
        }
      }
    }
    return count;
  }

  /** Files that schedules fetched, best effort: how many went. */
  async function deleteScheduled(
    files: { id: string }[],
    signal: AbortSignal | undefined,
  ): Promise<number> {
    let count = 0;
    for (const { id } of files) {
      if (signal?.aborted) break;
      try {
        await deleteUpload(deps, id, null);
        count++;
      } catch (e) {
        log(`Could not delete upload ${id} of a schedule; it is tried again later: ${reason(e)}`);
      }
    }
    return count;
  }

  return {
    async abortAbandoned({ olderThanMs, signal }) {
      const abandoned = and(
        eq(schema.uploads.status, "pending"),
        or(
          sql`${schema.uploads.updatedAt} < ${age(olderThanMs)}`,
          sql`${schema.uploads.createdAt} < ${age(PENDING_AT_MOST_MS)}`,
        ),
      );
      const found = await db
        .select({ id: schema.uploads.id })
        .from(schema.uploads)
        .where(abandoned)
        .orderBy(schema.uploads.updatedAt);
      let count = 0;
      for (const { id } of found) {
        if (signal?.aborted) break;
        try {
          const aborted = await storageTransaction(async (tx) => {
            // Checked again under the lock: it may have been completed or touched since.
            const [upload] = await tx
              .select()
              .from(schema.uploads)
              .where(and(eq(schema.uploads.id, id), abandoned))
              .for("update", { skipLocked: true });
            if (!upload) return false;
            await abortLocked(tx, storage, upload);
            return true;
          });
          if (aborted) {
            count++;
            log(`Aborted abandoned upload ${id}.`);
          }
        } catch (e) {
          log(`Could not abort abandoned upload ${id}; it is tried again later: ${reason(e)}`);
        }
      }
      return count;
    },

    async deleteLateFiles({ signal } = {}) {
      const age = (ms: number) => sql`now() - make_interval(secs => ${ms / 1000}::float8)`;
      await db.delete(schema.uploads).where(
        and(
          eq(schema.uploads.status, "aborted"),
          // Nobody's any more (D-197). The zip of an import is the worker's to forget.
          isNull(schema.uploads.teamId),
          isNull(schema.uploads.uploadedBy),
          eq(schema.uploads.forAttachments, false),
          sql`${schema.uploads.updatedAt} < ${age(LATE_FILE_WINDOW_MS)}`,
        ),
      );
      const found = await db
        .select({ id: schema.uploads.id, storageKey: schema.uploads.storageKey })
        .from(schema.uploads)
        .where(
          and(
            eq(schema.uploads.status, "aborted"),
            sql`${schema.uploads.updatedAt} < ${age(UPLOAD_URLS_EXPIRED_MS)}`,
            sql`${schema.uploads.updatedAt} > ${age(LATE_FILE_WINDOW_MS)}`,
          ),
        )
        .orderBy(schema.uploads.updatedAt);
      const inWindow = new Set(found.map((u) => u.id));
      for (const id of lateDeletes.keys()) if (!inWindow.has(id)) lateDeletes.delete(id);
      let count = await cleanAddresses(db, storage, { signal, log });
      for (const { id, storageKey } of found) {
        if (signal?.aborted) break;
        const done = lateDeletes.get(id) ?? 0;
        if (done >= LATE_FILE_DELETES) continue;
        try {
          // No lock: an aborted upload never comes back, and its key is its own.
          await storage.delete(storageKey);
          lateDeletes.set(id, done + 1);
          count++;
        } catch (e) {
          log(`Could not delete late files of upload ${id}; it is tried again later: ${reason(e)}`);
        }
      }
      return count;
    },

    async tidyScheduled(layerId, currentId, signal) {
      const u = schema.uploads;
      const older = await db
        .select({
          id: u.id,
          loaded: sql<boolean>`exists (select 1 from ${schema.jobs} j
            where j.upload_id = ${u}.id and j.status = 'succeeded'
              and j.type = any(${sql.param(REPLACE_JOB_TYPES)}::text[]))`,
        })
        .from(u)
        .where(
          and(
            eq(u.scheduleLayerId, layerId),
            // A run that has begun since is no concern of this one.
            sql`${u.createdAt} < (select c.created_at from ${u} c where c.id = ${currentId}::uuid)`,
            // Those have no file; their own passes see to them.
            notInArray(u.status, ["pending", "aborted"]),
          ),
        )
        .orderBy(desc(u.createdAt), desc(u.id));
      const before = older.find((o) => o.loaded)?.id;
      return deleteScheduled(
        older.filter((o) => o.id !== before),
        signal,
      );
    },

    async deleteLeftScheduled({ signal } = {}) {
      const u = schema.uploads;
      const left = await db
        .select({ id: u.id })
        .from(u)
        .where(
          and(
            isNotNull(u.scheduleLayerId),
            notInArray(u.status, ["pending", "aborted"]),
            sql`not exists (select 1 from ${schema.layerSchedules} s
              where s.layer_id = ${u}.schedule_layer_id)`,
            // The delete looks again; this only spares it the attempt.
            sql`not exists (select 1 from ${schema.layers} l where l.upload_id = ${u}.id)`,
            sql`not exists (select 1 from ${schema.jobs} j
              where j.upload_id = ${u}.id and j.status in ('queued', 'running'))`,
          ),
        )
        .orderBy(u.createdAt);
      return deleteScheduled(left, signal);
    },

    async deleteReplaced({ signal } = {}) {
      const replaced = replacedUpload(options.replacedGraceSeconds ?? REPLACED_GRACE_SECONDS);
      // Each delete asks again, which reads the loads again: so many a round at most.
      const found = await db
        .select({ id: schema.uploads.id })
        .from(schema.uploads)
        .where(replaced)
        .orderBy(schema.uploads.createdAt)
        .limit(REPLACED_PER_ROUND);
      return deleteFound(
        found,
        replaced,
        signal,
        (id) => `Deleted upload ${id}: its layer's data has been replaced twice since.`,
      );
    },

    async deleteUnused({ signal } = {}) {
      const u = schema.uploads;
      // Plain SQL: the row's `updated_at` is not for this. Written also without the
      // setting, so that turning it on counts from when a file was last used.
      await db.execute(
        sql`update ${u} set unused_since = null where unused_since is not null and not ${unusedUpload}`,
      );
      await db.execute(
        sql`update ${u} set unused_since = now() where unused_since is null and ${unusedUpload}`,
      );
      // The same for earlier files of living layers, which `deleteReplaced` reads.
      await db.execute(
        sql`update ${u} set earlier_since = null where earlier_since is not null and not ${earlierUpload}`,
      );
      await db.execute(
        sql`update ${u} set earlier_since = now() where earlier_since is null and ${earlierUpload}`,
      );
      const days = options.unusedUploadDays;
      if (!days) return 0;
      // A job of it that ended since, say a retry that failed again, starts the count anew:
      // the row is looked at only every round.
      const due = sql`(${unusedUpload}
        and ${u.unusedSince} < now() - make_interval(days => ${days}::int)
        and not exists (select 1 from ${schema.jobs} rj where rj.upload_id = ${outer(u.id)}
          and rj.type <> 'drop_uploaded_table'
          and rj.updated_at > now() - make_interval(days => ${days}::int)))`;
      const found = await db.select({ id: u.id }).from(u).where(due).orderBy(u.unusedSince);
      return deleteFound(
        found,
        due,
        signal,
        (id) =>
          `Deleted upload ${id}: no layer had used it for ${days === 1 ? "1 day" : `${days} days`}.`,
      );
    },
  };
}
