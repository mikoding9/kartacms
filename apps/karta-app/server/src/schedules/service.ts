/**
 * A layer's schedule (D-176), as people see and set it. The runner does the work.
 *
 * The address and the header's value are for whoever manages the layer: they
 * are in no error, log line or audit entry, and the value in no answer.
 */
import { and, desc, eq, gte, isNotNull, or, sql } from "drizzle-orm";
import { countLive } from "../attachments/data.js";
import type { CurrentUser } from "../auth/guard.js";
import { APP_NAME } from "../brand.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import type { JobUser } from "../jobs/access.js";
import type { DbOrTx } from "../jobs/service.js";
import { lastErrorOf, seesScheduleWordsSql, withoutToolWords } from "../jobs/tool-words.js";
import { HostLimiter } from "../net/limiter.js";
import { isAllowedHeaderName, isAllowedHeaderValue } from "../net/safe-fetch.js";
import { type Downloader, OutboundError } from "../net/types.js";
import { assertManages, type Manager } from "../permissions/manage.js";
import { managesLayerSql } from "../permissions/managed.js";
import { reason } from "../reason.js";
import { hasRecipe, layerHasRecipe } from "../recipes/made.js";
import type { RecipeService } from "../recipes/service.js";
import { refuseFieldChange } from "../registry/open-jobs.js";
import { SECRETS_KEY_MISSING, type SecretBox, SecretsUnavailable } from "../secrets.js";
import { checkReplace } from "../uploads/service.js";
import { databaseNow, isStopped, MAX_FAILURES, type ScheduleRow } from "./state.js";
import { nextRun, type Timing } from "./when.js";

/** Addresses that one person can have looked up at once, on this replica (D-223). */
const MAX_CHECKS = 2;
/** The most failures the bell is given. */
const FAILURE_LIST_LIMIT = 20;

export interface ScheduleInput extends Timing {
  /** Left out: the address stays. */
  url?: string | undefined;
  /** Left out: the header stays while the address does. Null removes it. */
  header?: { name: string; value?: string | undefined } | null | undefined;
  enabled: boolean;
}

export interface ScheduleJson extends Timing {
  url: string | null;
  headerName: string | null;
  hasHeader: boolean;
  enabled: boolean;
  /** Turned off by kartaCMS after MAX_FAILURES failures. */
  stopped: boolean;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  /** When the last run ended; null while one is under way. */
  endedAt: Date | null;
  lastStatus: ScheduleRow["lastStatus"];
  lastError: string | null;
  failures: number;
  jobId: string | null;
  setBy: { id: string; name: string } | null;
}

/** For the bell: a layer whose last run failed. */
export interface ScheduleFailure {
  layer: { id: string; slug: string; title: string };
  endedAt: Date;
  error: string | null;
  failures: number;
  stopped: boolean;
  jobId: string | null;
}

export interface ScheduleService {
  /** The route's guard has checked that the caller manages the layer. */
  get(layerId: string, user: JobUser): Promise<ScheduleJson | null>;
  /** Also drops a run that has not begun; refused while one is under way. */
  set(
    layerId: string,
    input: ScheduleInput,
    user: Manager & Pick<CurrentUser, "isAdmin">,
  ): Promise<ScheduleJson>;
  /** Resolves to whether there was one. A job it has started goes on. */
  remove(layerId: string, user: Manager): Promise<boolean>;
  /** "Reload now": a round takes it, on a replica that works in the background (D-185). */
  requestRun(layerId: string, user: CurrentUser): Promise<ScheduleJson>;
  /** Of the layers the person manages, those whose last run failed, newest first. */
  failures(user: Pick<CurrentUser, "id" | "isAdmin" | "key">): Promise<ScheduleFailure[]>;
}

/** Wanted or under way. */
const isRunning = (row: Pick<ScheduleRow, "runId" | "runRequestedAt">): boolean =>
  row.runId !== null || row.runRequestedAt !== null;

/** Begun: one that only waits, perhaps for a replica that isn't there, keeps nobody from a change. */
const isUnderWay = (row: Pick<ScheduleRow, "runId" | "runToken" | "jobId">): boolean =>
  row.runId !== null && (row.runToken !== null || row.jobId !== null);

const running = () =>
  new ApiError(409, "schedule_running", "A run is under way. Wait until it ends.");

const notAllowed = (message: string) => new ApiError(422, "url_not_allowed", message);
const unreachable = () =>
  notAllowed("The server can't find this address, or isn't allowed to reach it.");

const invalidHeader = (message: string) => new ApiError(400, "invalid_header", message);

/** What a saved address and header come to, given the stored row. */
function source(row: ScheduleRow | undefined, input: ScheduleInput) {
  const url = input.url?.trim() ?? row?.url ?? null;
  if (!url) throw new ApiError(422, "url_required", "Give the address to load the file from.");
  if (!URL.canParse(url)) throw notAllowed("The address is not a web address.");
  const moved = url !== row?.url;
  // For the very address it was given for: another path of the same server may
  // be another one's.
  const stored = moved ? null : (row?.headerName ?? null);

  let header: { name: string; value: string | undefined } | null;
  if (input.header === undefined) header = stored ? { name: stored, value: undefined } : null;
  else if (input.header === null) header = null;
  else {
    const { name, value } = input.header;
    if (!isAllowedHeaderName(name)) throw invalidHeader("This header can't be set.");
    if (value !== undefined && !isAllowedHeaderValue(value)) {
      throw invalidHeader("The header's value holds characters that can't be sent.");
    }
    if (value !== undefined || stored) header = { name, value };
    // Its value was for the old address: dropped, not refused.
    else if (row?.headerName && moved) header = null;
    else throw invalidHeader("Give the header's value.");
  }
  const headerChanged =
    header?.value !== undefined || (header?.name ?? null) !== (row?.headerName ?? null);
  return { url, header, moved, headerChanged };
}

export function createScheduleService(
  db: Db,
  options: {
    downloader: Pick<Downloader, "check">;
    secrets: Pick<SecretBox, "encrypt">;
    /** Runs layers made from other layers (D-253), with the rights of who asks. */
    recipes?: Pick<RecipeService, "run"> | undefined;
    /** Begins a round at once where this replica does them; elsewhere the next is seconds away. */
    wake?: (() => void) | undefined;
  },
): ScheduleService {
  const checks = new HostLimiter({ maxInFlight: MAX_CHECKS, queue: 0, queueTimeoutMs: 0 });

  /** Asks the DNS for one person, who then waits for the answer before asking for much more. */
  async function checking<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const done = await checks.acquire(userId).catch(() => {
      throw new ApiError(
        429,
        "too_many_checks",
        "Other addresses of yours are still being checked. Try again in a few seconds.",
      );
    });
    try {
      return await work();
    } finally {
      done();
    }
  }

  async function json(tx: DbOrTx, row: ScheduleRow, user: JobUser): Promise<ScheduleJson> {
    const [person] = row.setBy
      ? await tx
          .select({ id: schema.users.id, name: schema.users.name })
          .from(schema.users)
          .where(eq(schema.users.id, row.setBy))
      : [];
    const now = isRunning(row);
    return {
      url: row.url,
      headerName: row.headerName,
      hasHeader: row.secretCiphertext !== null,
      every: row.every,
      atMinute: row.atMinute,
      atHour: row.atHour,
      onWeekday: row.onWeekday,
      enabled: row.enabled,
      stopped: isStopped(row),
      nextRunAt: row.nextRunAt,
      lastRunAt: row.lastRunAt,
      endedAt: now ? null : row.lastEndedAt,
      lastStatus: now ? "running" : row.lastStatus,
      lastError: now ? null : await lastErrorOf(tx, row, user),
      failures: row.failures,
      jobId: row.runRequestedAt ? null : row.jobId,
      setBy: person ?? null,
    };
  }

  async function find(tx: DbOrTx, layerId: string, lock = false) {
    const query = tx
      .select()
      .from(schema.layerSchedules)
      .where(eq(schema.layerSchedules.layerId, layerId));
    const [row] = lock ? await query.for("update") : await query;
    return row;
  }

  async function checkAddress(url: string, byAdmin: boolean): Promise<void> {
    try {
      await options.downloader.check(url, { byAdmin });
    } catch (e) {
      if (!(e instanceof OutboundError)) throw e;
      // One answer for both, so that nobody can ask which internal names exist.
      if (e.code === "blocked_address" || e.code === "network") {
        throw unreachable();
      }
      throw notAllowed(e.message);
    }
  }

  /**
   * Whether anyone could have set this address: it then needs no approval, and
   * gets none, so that it can't lead inside later.
   */
  async function isPublic(url: string): Promise<boolean> {
    try {
      await options.downloader.check(url, { byAdmin: false });
      return true;
    } catch (e) {
      if (e instanceof OutboundError && e.code === "blocked_address") return false;
      // Anything else, such as no answer from the DNS, says nothing of where it
      // leads, so it must not count as an approval.
      if (e instanceof OutboundError) throw unreachable();
      throw e;
    }
  }

  function encrypt(value: string): Buffer {
    try {
      return options.secrets.encrypt(value);
    } catch (e) {
      if (!(e instanceof SecretsUnavailable)) throw e;
      throw new ApiError(409, "secrets_key_missing", SECRETS_KEY_MISSING);
    }
  }

  return {
    async get(layerId, user) {
      const row = await find(db, layerId);
      return row ? json(db, row, user) : null;
    },

    async set(layerId, input, user) {
      const [layer] = await db
        .select({ sourceType: schema.layers.sourceType })
        .from(schema.layers)
        .where(eq(schema.layers.id, layerId));
      if (!layer) throw notThere("layer", layerId);
      if (layer.sourceType === "remote") {
        throw new ApiError(
          422,
          "schedule_not_supported",
          `A remote layer's data is not in ${APP_NAME}: there is nothing to reload.`,
        );
      }
      // Like a table, it is made again where it is (D-253). One can only stop being that.
      const made = await hasRecipe(db, layerId);
      if (made && (input.url || input.header)) throw layerHasRecipe();
      const isUpload = layer.sourceType === "upload" && !made;
      if (!isUpload && (input.url || input.header)) {
        throw notAllowed("A registered table is refreshed where it is: it has no address.");
      }
      // An address on an internal host that an admin sets, and so approves.
      let approvedUrl: string | undefined;
      if (isUpload) {
        // Outside the transaction, since it asks the DNS. For the answer only:
        // the download makes the same check on every connection.
        const { url, moved } = source(await find(db, layerId), input);
        if (moved) {
          await checking(user.id, async () => {
            await checkAddress(url, user.isAdmin);
            if (user.isAdmin && !(await isPublic(url))) approvedUrl = url;
          });
        }
      }
      try {
        return await transact(db, async (tx) => {
          const { isAdmin, layer } = await assertManages(tx, user, layerId);
          const row = await find(tx, layerId, true);
          if (made && !(await hasRecipe(tx, layerId))) {
            throw new ApiError(422, "url_required", "Give the address to load the file from.");
          }
          if (row && isUnderWay(row)) throw running();
          const { every, atMinute, atHour, onWeekday, enabled } = input;
          const timing = { every, atMinute, atHour, onWeekday };
          // A reload would undo the field change that is under way (D-178).
          if (isUpload && enabled !== false) await refuseFieldChange(tx, layerId);
          // A reload would remove the features' attachments, and can't ask (D-186).
          if (isUpload && (layer.attachmentsEnabled || (await countLive(tx, layer)) > 0)) {
            throw new ApiError(
              409,
              "attachments_on",
              layer.attachmentsEnabled
                ? "Photos and files are turned on for this layer, and a reload would remove them. Delete them, then turn photos and files off."
                : "This layer's features still have photos and files, which a reload would remove. Turn photos and files on, and delete them first.",
            );
          }
          const wanted = isUpload ? source(row, input) : undefined;
          // Changing the header or the times neither approves an address nor
          // takes that back; a new one has only what was found of it above.
          const approved = wanted?.moved
            ? isAdmin && wanted.url === approvedUrl
            : (row?.addressByAdmin ?? false);
          // What is sent to an internal host is the admin's to say.
          if (wanted?.headerChanged && !wanted.moved && approved && !isAdmin) {
            throw new ApiError(
              403,
              "admin_required",
              "An admin set this address on a private network, so only an admin can change its header.",
            );
          }
          const header = wanted?.header ?? null;
          let secretCiphertext: Buffer | null = null;
          if (header?.value !== undefined) secretCiphertext = encrypt(header.value);
          else if (header) secretCiphertext = row?.secretCiphertext ?? null;
          const changed = wanted !== undefined && (wanted.moved || wanted.headerChanged);
          // That failure is dealt with: the bell need not show it any more.
          const settled = row?.lastStatus === "failed" && (changed || isStopped(row));
          // Sent to Hatchet, which finds it gone when its turn comes.
          const waited = row !== undefined && row.runId !== null;
          // Another time or a pause takes nothing back from who asked for a run of a made
          // layer (D-253). One that a changed source asked for is held by a pause.
          const asked =
            made && row && (row.runByHand || enabled)
              ? (row.runRequestedAt ?? (waited ? new Date() : null))
              : null;
          const values = {
            ...timing,
            url: wanted?.url ?? null,
            headerName: header?.name ?? null,
            secretCiphertext,
            addressByAdmin: approved,
            enabled,
            nextRunAt: enabled ? nextRun(timing, await databaseNow(tx)) : null,
            failures: 0,
            setBy: user.id,
            updatedAt: new Date(),
            // What another request was answered with says nothing about this one.
            // The hash stays: the same file is the same file.
            ...(changed ? { etag: null, lastModified: null } : {}),
            ...(settled || waited ? { lastStatus: null, lastError: null } : {}),
            // A run that only waited was for the schedule as it was.
            runId: null,
            runAttempt: null,
            hatchetRunId: null,
            runSeenAt: null,
            runRequestedAt: asked,
            runByHand: asked !== null && row?.runByHand === true,
          };
          const [saved] = await tx
            .insert(schema.layerSchedules)
            .values({ layerId, ...values })
            .onConflictDoUpdate({ target: schema.layerSchedules.layerId, set: values })
            .returning();
          if (!saved) throw new Error("Saving the schedule returned no row.");
          return json(tx, saved, user);
        });
      } catch (e) {
        if (e instanceof ApiError) throw e;
        // The driver's error repeats the values of the query, the address among them.
        throw new Error(`Saving a schedule failed: ${reason(e)}`);
      }
    },

    async remove(layerId, user) {
      return transact(db, async (tx) => {
        await assertManages(tx, user, layerId);
        // A made layer keeps its row, which its runs need: only the clock goes (D-253).
        if (await hasRecipe(tx, layerId)) {
          const s = schema.layerSchedules;
          const kept = await tx
            .update(s)
            .set({ every: null, nextRunAt: null, updatedAt: new Date() })
            .where(and(eq(s.layerId, layerId), isNotNull(s.every)))
            .returning({ layerId: s.layerId });
          return kept.length > 0;
        }
        const gone = await tx
          .delete(schema.layerSchedules)
          .where(eq(schema.layerSchedules.layerId, layerId))
          .returning({ layerId: schema.layerSchedules.layerId });
        return gone.length > 0;
      });
    },

    async requestRun(layerId, user) {
      if (options.recipes && (await hasRecipe(db, layerId))) {
        await options.recipes.run(layerId, user);
        const row = await find(db, layerId);
        if (row) return json(db, row, user);
      }
      const asked = await transact(db, async (tx) => {
        const { layer } = await assertManages(tx, user, layerId);
        const row = await find(tx, layerId, true);
        if (!row) {
          throw new ApiError(404, "schedule_not_found", "This layer has no schedule.");
        }
        if (isRunning(row)) throw running();
        if (layer.sourceType === "upload") await checkReplace(tx, layerId, layer.kind);
        const [wanted] = await tx
          .update(schema.layerSchedules)
          .set({ runRequestedAt: sql`now()`, runByHand: true })
          .where(eq(schema.layerSchedules.layerId, layerId))
          .returning();
        if (!wanted) throw new Error("Asking for a run returned no row.");
        return json(tx, wanted, user);
      });
      options.wake?.();
      return asked;
    },

    async failures(user) {
      const s = schema.layerSchedules;
      const rows = await db
        .select({
          layer: { id: schema.layers.id, slug: schema.layers.slug, title: schema.layers.title },
          endedAt: s.lastEndedAt,
          error: s.lastError,
          sees: seesScheduleWordsSql(user),
          failures: s.failures,
          enabled: s.enabled,
          jobId: s.jobId,
        })
        .from(s)
        .innerJoin(schema.layers, eq(schema.layers.id, s.layerId))
        .where(
          and(
            eq(s.lastStatus, "failed"),
            // Not one that a person has turned off since.
            or(s.enabled, gte(s.failures, MAX_FAILURES)),
            user.isAdmin ? undefined : managesLayerSql(schema.layers.id, user.id),
          ),
        )
        .orderBy(desc(s.lastEndedAt), desc(s.layerId))
        .limit(FAILURE_LIST_LIMIT);
      return rows.flatMap(({ endedAt, enabled, sees, error, ...rest }) =>
        endedAt
          ? [
              {
                ...rest,
                error: withoutToolWords(error, sees),
                endedAt,
                stopped: isStopped({ enabled, failures: rest.failures }),
              },
            ]
          : [],
      );
    },
  };
}
