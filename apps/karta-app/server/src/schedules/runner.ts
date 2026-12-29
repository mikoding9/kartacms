/**
 * Runs the schedules (D-176) in the background (D-185). Every few seconds a round
 * settles the runs whose jobs have ended, and gives those that are due to Hatchet,
 * which starts them one by one, on any replica. Rounds need no lock (D-191): each
 * change holds only while the row is as the round found it.
 *
 * A run is a row's `run_id`. Hatchet starts it again elsewhere when a worker
 * goes silent, and one that was only frozen carries on when it wakes. So each
 * execution first writes a `run_token` of its own, and everything it writes
 * holds only while the row still has that token: the last to claim a run has it,
 * and the others find it gone, change nothing and give up their file. An earlier
 * attempt of Hatchet's can't claim what a later one has claimed.
 *
 * A schedule belongs to its layer, not to who set it. It goes on when that
 * person leaves or loses the layer, because it can do nothing they could not
 * have done and gives nobody anything: it brings the same address's file into
 * the same layer, through the replace that keeps every row rule and permission.
 * Whoever manages the layer sees it and can change it or turn it off. What only
 * an admin may do, a private address, stays tied to the address an admin saved
 * and to the operator's list as it is at each run.
 *
 * Except for a layer made from other layers (D-253): its runs read those, so they use the
 * rights that its recipe's owner has at that moment. Besides the clock and a person, a
 * change of a source asks for them.
 */
import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import {
  HOST_KEY,
  NOBODY,
  PERSON_KEY,
  RUN_TASK,
  type TaskContext,
  TaskFailed,
  TaskTryAgain,
} from "../background/tasks.js";
import { APP_NAME } from "../brand.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { JobQueue, RunState } from "../jobs/queue.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { type Downloader, type DownloadInit, OutboundError } from "../net/types.js";
import { lockForChange } from "../permissions/manage.js";
import { reason } from "../reason.js";
import {
  hasRecipeSql,
  notStoppedSql,
  recordStop,
  stopRecipe,
  tooOftenSql,
} from "../recipes/made.js";
import { followSources, recipeOf, recordRun, STOP_MESSAGES } from "../recipes/run.js";
import type { LayerRegistry } from "../registry/layers.js";
import { type SecretBox, SecretDecryptError } from "../secrets.js";
import type { StorageLimit } from "../uploads/limit.js";
import {
  extensionOf,
  REPLACE_JOB_TYPES,
  type UploadKind,
  type UploadService,
  uploadKind,
} from "../uploads/service.js";
import { fileExtension } from "./file-type.js";
import { databaseNow, isStopped, MAX_FAILURES, type ScheduleRow } from "./state.js";
import { nextRun } from "./when.js";

/** How often a run that broke is tried again (Hatchet does it). */
export const MAX_RETRIES = 3;
/** How often a run asks whether it is still the row's. */
const BEAT_MS = 30_000;
/** How long the server at the address may say nothing. */
const IDLE_TIMEOUT_MS = 2 * 60_000;
/** A slower server would keep the others waiting for as long as a download may take. */
const SLOWEST = { bytesPerSecond: 10_000, afterMs: 60_000 };
/** A run without a job that nobody has spoken for since: Hatchet is asked about it. */
const LOST_AFTER_SECONDS = 15 * 60;
/** A claimed run that Hatchet was never told of: the round died in between. */
const NEVER_SENT_AFTER_SECONDS = 2 * 60;
/** How long `stop` waits for the downloads to let go, and for a database that may not answer. */
const STOP_GRACE_MS = 4_000;
/** Longer validators are not kept: the hash still tells. */
const MAX_VALIDATOR = 1000;
const MAX_ERROR = 500;

const s = schema.layerSchedules;

export interface ScheduleRunner {
  /** Settles the runs that have ended, then sends those that are due to Hatchet. */
  round(): Promise<void>;
  /**
   * One run, as Hatchet starts it. Resolves when there is nothing more to do for
   * it, also when it is another's by now. Throws TaskFailed when the run has
   * failed, and anything else to be started again.
   */
  run(input: Record<string, unknown>, ctx: TaskContext): Promise<{ outcome: string }>;
  /**
   * Ends the runs that Hatchet no longer has, whose process died, and gives those
   * back that never started. Resolves to how many have ended.
   */
  failLost(options?: { signal?: AbortSignal | undefined }): Promise<number>;
  /**
   * Starts nothing more, gives the downloads under way back, to begin again on
   * another replica, and waits a few seconds for them to let go.
   */
  stop(): Promise<void>;
}

export interface ScheduleRunnerOptions extends StorageLimit {
  db: Db;
  queue: Pick<JobQueue, "enqueue" | "runState">;
  /** What a host is called in Hatchet: a hash that doesn't tell its name. */
  hostKey: (hostname: string) => string;
  downloader: Pick<Downloader, "download">;
  uploads: Pick<UploadService, "receive" | "recordReplace" | "discard" | "tidyScheduled">;
  registry: Pick<LayerRegistry, "refresh" | "rebuildFailed">;
  jobs: Pick<JobService, "record" | "enqueue">;
  secrets: Pick<SecretBox, "decrypt">;
  audit?: Pick<AuditService, "record"> | undefined;
  log?: ((message: string) => void) | undefined;
  beatMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
  slowest?: DownloadInit["slowest"];
  stopGraceMs?: number | undefined;
}

type Layer = Pick<
  typeof schema.layers.$inferSelect,
  "id" | "slug" | "kind" | "sourceType" | "uploadId"
> & {
  /** It is made from other layers (D-253). */
  made: boolean;
};

interface Run {
  own: OwnRun;
  schedule: ScheduleRow;
  layer: Layer;
}

type Outcome =
  | {
      status: "ok" | "unchanged" | "cancelled";
      validators?: Pick<ScheduleRow, "etag" | "lastModified">;
    }
  | { status: "failed"; error: string };

/** A run, and what its row must still say for a change to hold. */
interface OwnRun {
  layerId: string;
  id: string;
  /** The execution that has it. */
  token?: string;
  /** The job that it waits for. */
  jobId?: string;
}

/** A run that a round has taken, before Hatchet has it. */
interface Claimed {
  own: OwnRun;
  /** Null for a registered table. */
  host: string | null;
  setBy: string | null;
}

/** Why a run under way was told to stop. */
type Halt = "stopping" | "cancelled" | "gone";

/** A row whose run has ended, as it was, and whether that stopped the schedule. */
interface Closed {
  row: ScheduleRow;
  stops: boolean;
}

/** The run's row is no longer its own: removed, taken for dead, or another execution's. */
class RunGone extends Error {}

/**
 * What went wrong, for whoever manages the layer: never the address, the
 * header or a query. Undefined for an error of kartaCMS's own, which is logged.
 */
export function failureMessage(error: unknown, started: boolean): string | undefined {
  if (error instanceof OutboundError) {
    switch (error.code) {
      case "blocked_address":
        return "The server can't find the address, or isn't allowed to reach it.";
      case "network":
        // Until something has arrived, one answer for both, so that a run can't
        // be used to ask which internal names exist.
        return started
          ? "The connection broke before the whole file had arrived."
          : "The server can't find the address, or isn't allowed to reach it.";
      case "timeout":
        return "The download took too long, or the address stopped answering.";
      case "too_large":
        return "The file is larger than an upload may be.";
      default:
        return error.message;
    }
  }
  if (error instanceof SecretDecryptError) {
    return "The stored header can't be read with the server's current key. Set it again.";
  }
  if (error instanceof ApiError) {
    const permissions = error.details?.permissions;
    if (error.code === "columns_no_longer_fit" && Array.isArray(permissions) && permissions.length)
      // The message names the teams, which only admins may know (D-169).
      return "The table lacks columns that a row rule on this layer uses. Only an admin can remove a row rule.";
    return error.message;
  }
  return undefined;
}

/** The server's own failure, for whoever manages the layer. */
const BROKEN = `Something went wrong in ${APP_NAME}. The server's log says more.`;

/**
 * Whether another try may help: a connection that failed. A refused address is
 * among them: were it the only one to end at once, the time a run takes would
 * tell which internal names exist.
 */
const isConnectionFailure = (error: unknown): boolean =>
  error instanceof OutboundError && ["network", "timeout", "blocked_address"].includes(error.code);

/** Whose server a run waits for; null for a registered table. */
const hostnameOf = (url: string | null): string | null =>
  url !== null && URL.canParse(url) ? new URL(url).hostname : null;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * No other layer is being made for the owner of this one's recipe, if the storage limit
 * holds for them: then only one is at a time (D-253, recipes/retry.ts).
 */
const ownerIsFree = (layerId: SQL) => sql`not exists (select 1 from ${schema.recipes} r
  join ${schema.users} u on u.id = r.owner_id and u.role <> 'admin'
  join ${schema.jobs} j on j.type = 'recipe_run' and j.status in ('queued', 'running')
    and j.payload ->> 'owner_id' = r.owner_id::text
  where r.layer_id = ${layerId})`;

/** Not while a replace or a build of the layer is going on (D-116). */
const layerIsFree = (layerId: SQL) => sql`not exists (select 1 from ${schema.jobs} j
  where j.layer_id = ${layerId} and j.type = any(${sql.param(REPLACE_JOB_TYPES)}::text[])
    and j.status in ('queued', 'running'))`;

export function createScheduleRunner(options: ScheduleRunnerOptions): ScheduleRunner {
  const { db, uploads, registry, jobs, queue } = options;
  const log = options.log ?? (() => {});
  /** The executions of this process, by their token. */
  const active = new Map<string, { halt: (why: Halt) => void; done: Promise<unknown> }>();
  /** Deletions of old files: nothing waits for them but the end. */
  const tidying = new Set<Promise<void>>();
  const stopTidying = new AbortController();
  let stopping = false;

  const mine = ({ layerId, id, token, jobId }: OwnRun) =>
    and(
      eq(s.layerId, layerId),
      eq(s.runId, id),
      token === undefined ? undefined : eq(s.runToken, token),
      jobId === undefined ? undefined : eq(s.jobId, jobId),
    );

  /** Nobody has spoken for the run for so long. */
  const quietFor = (seconds: number) =>
    or(isNull(s.runSeenAt), lt(s.runSeenAt, sql`now() - make_interval(secs => ${seconds})`));

  /** Takes runs without a job from their rows, which want one again: the next round sees to it. */
  async function giveBack(which: SQL | undefined): Promise<void> {
    await db
      .update(s)
      .set({
        runId: null,
        runToken: null,
        runAttempt: null,
        hatchetRunId: null,
        runSeenAt: null,
        lastStatus: null,
        runRequestedAt: sql`now()`,
      })
      .where(and(which, isNotNull(s.runId), isNull(s.jobId)));
  }

  /** In the audit log as the schedule's own doing, with who set it. */
  async function record(
    layerId: string,
    setBy: string | null,
    action: "scheduled_refresh" | "schedule_stopped",
    details: Record<string, unknown> = {},
  ): Promise<void> {
    try {
      const [layer] = await db
        .select({ title: schema.layers.title })
        .from(schema.layers)
        .where(eq(schema.layers.id, layerId));
      const [person] = setBy
        ? await db
            .select({ id: schema.users.id, name: schema.users.name })
            .from(schema.users)
            .where(eq(schema.users.id, setBy))
        : [];
      await options.audit?.record({
        actorId: null,
        actorLabel: "Schedule",
        action,
        entityType: "layer",
        entityId: layerId,
        title: layer?.title ?? null,
        method: "POST",
        route: "/api/layers/:id/schedule/run",
        status: 200,
        details: { setBy: person ?? null, ...details },
      });
    } catch (e) {
      log(`Schedules: could not record ${action} of layer ${layerId}: ${reason(e)}`);
    }
  }

  /** Ends a run in the caller's transaction, if it still is the row's; `afterwards` after it. */
  async function close(
    tx: DbOrTx,
    run: OwnRun,
    outcome: Outcome,
    also?: SQL,
  ): Promise<Closed | undefined> {
    const failed = outcome.status === "failed";
    const [row] = await tx
      .select()
      .from(s)
      .where(and(mine(run), also))
      .for("update");
    if (!row) return undefined;
    const wasStopped = isStopped(row);
    let { failures, enabled } = row;
    // A cancelled job says nothing about the address. A run asked for while the
    // schedule is off doesn't count towards stopping it.
    if (failed && (enabled || wasStopped)) failures++;
    else if (outcome.status === "ok" || outcome.status === "unchanged") failures = 0;
    // What stopped it is over; what a person turned off stays off.
    if (wasStopped && failures === 0) enabled = true;
    const stops = enabled && failures >= MAX_FAILURES;
    if (stops) enabled = false;
    await tx
      .update(s)
      .set({
        runId: null,
        runToken: null,
        runAttempt: null,
        hatchetRunId: null,
        runByHand: false,
        runSeenAt: null,
        lastEndedAt: sql`now()`,
        lastStatus: outcome.status,
        lastError: failed ? outcome.error.slice(0, MAX_ERROR) : null,
        failures,
        enabled,
        ...(stops ? { nextRunAt: null } : {}),
        ...(enabled && wasStopped ? { nextRunAt: nextRun(row, await databaseNow(tx)) } : {}),
        ...("validators" in outcome ? outcome.validators : {}),
      })
      .where(mine(run));
    return { row, stops };
  }

  /** Whether the run was still there to end. */
  async function finish(run: OwnRun, outcome: Outcome, also?: SQL): Promise<boolean> {
    const closed = await transact(db, (tx) => close(tx, run, outcome, also));
    if (closed) await afterwards(run, outcome, closed);
    return closed !== undefined;
  }

  async function afterwards(run: OwnRun, outcome: Outcome, { row, stops }: Closed): Promise<void> {
    if (outcome.status === "failed")
      log(`Schedules: the run of layer ${run.layerId} failed: ${outcome.error}`);
    if (stops) {
      await record(run.layerId, row.setBy, "schedule_stopped", { failures: MAX_FAILURES });
    }
    const worked = outcome.status === "ok" || outcome.status === "unchanged";
    if (row.fileUploadId && worked) tidy(run.layerId, row.fileUploadId);
  }

  /** Of the files the schedule loaded, the present one and the one before are kept. */
  function tidy(layerId: string, currentId: string): void {
    if (stopping) return;
    const done = uploads
      .tidyScheduled(layerId, currentId, stopTidying.signal)
      .then(() => {})
      .catch((e: unknown) =>
        log(`Schedules: could not tidy the files of layer ${layerId}: ${reason(e)}`),
      )
      .finally(() => tidying.delete(done));
    tidying.add(done);
  }

  /** Says that the run is alive. False when it is no longer this execution's. */
  async function beat(own: OwnRun): Promise<boolean> {
    const kept = await db
      .update(s)
      .set({ runSeenAt: sql`now()` })
      .where(mine(own))
      .returning({ id: s.runId });
    return kept.length > 0;
  }

  /** Gives the run its job, in the transaction that records it: both or neither. */
  async function giveJob(tx: DbOrTx, run: OwnRun, jobId: string): Promise<void> {
    const kept = await tx
      .update(s)
      .set({ jobId })
      .where(mine(run))
      .returning({ layerId: s.layerId });
    if (kept.length === 0) throw new RunGone();
  }

  /**
   * The run of a published layer goes on with the build that its replace
   * recorded (D-118). False when there is none, or it is gone.
   */
  async function goOnWithBuild(run: OwnRun, result: unknown): Promise<boolean> {
    const buildId = (result as { rebuild_job_id?: unknown } | null)?.rebuild_job_id;
    if (typeof buildId !== "string") return false;
    const [build] = await db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, buildId));
    if (!build) return false;
    await db.update(s).set({ jobId: build.id }).where(mine(run));
    return true;
  }

  /** The outcome of a run is its last job's. True when a run got another job, which may have ended. */
  async function settle(): Promise<boolean> {
    let again = false;
    const ended = await db
      .select({
        layerId: s.layerId,
        id: s.runId,
        jobId: schema.jobs.id,
        type: schema.jobs.type,
        status: schema.jobs.status,
        error: schema.jobs.error,
        result: schema.jobs.result,
      })
      .from(s)
      .innerJoin(schema.jobs, eq(schema.jobs.id, s.jobId))
      .where(
        and(isNotNull(s.runId), inArray(schema.jobs.status, ["succeeded", "failed", "cancelled"])),
      );
    for (const { layerId, id, jobId, type, status, error, result } of ended) {
      if (id === null) continue;
      const own = { layerId, id, jobId };
      if ((type === "vector_ingest" || type === "recipe_run") && status === "succeeded") {
        if (await goOnWithBuild(own, result)) {
          again = true;
          continue;
        }
      }
      const failure = error ?? "The job failed.";
      const outcome: Outcome =
        status === "failed"
          ? {
              status: "failed",
              error:
                type === "vector_tile_build"
                  ? `The new data is loaded, but its tiles could not be built: ${failure}`
                  : failure,
            }
          : { status: status === "cancelled" ? "cancelled" : "ok" };
      await finish(own, outcome);
    }
    return again;
  }

  /**
   * Takes the run that has been due longest. One missed for days is due once.
   * One at a time, so that a round that dies leaves one behind at most.
   */
  async function claim(): Promise<Claimed | undefined> {
    return transact(db, async (tx) => {
      const [due] = await tx
        .select()
        .from(s)
        .where(
          and(
            isNull(s.runId),
            or(
              isNotNull(s.runRequestedAt),
              and(s.enabled, sql`${s.nextRunAt} <= now()`, notStoppedSql(sql`${s.layerId}`)),
            ),
            layerIsFree(sql`${s.layerId}`),
            // Not sent only to be given back.
            sql`not (${hasRecipeSql(sql`${s.layerId}`)} and ${tooOftenSql(sql`${s.layerId}`)})`,
            options.userStorageMaxBytes === undefined ? undefined : ownerIsFree(sql`${s.layerId}`),
          ),
        )
        .orderBy(asc(sql`coalesce(${s.runRequestedAt}, ${s.nextRunAt})`), asc(s.layerId))
        .limit(1)
        .for("update", { skipLocked: true });
      if (!due) return undefined;
      const now = await databaseNow(tx);
      const id = randomUUID();
      await tx
        .update(s)
        .set({
          runId: id,
          runToken: null,
          runAttempt: null,
          hatchetRunId: null,
          runSeenAt: sql`now()`,
          runRequestedAt: null,
          nextRunAt: due.enabled ? nextRun(due, now) : null,
          lastRunAt: now,
          lastStatus: "running",
          lastError: null,
          lastEndedAt: null,
          // The last run's: this one has none yet.
          jobId: null,
        })
        .where(eq(s.layerId, due.layerId));
      return { own: { layerId: due.layerId, id }, host: hostnameOf(due.url), setBy: due.setBy };
    });
  }

  /** Hands a claimed run to Hatchet, or back to its row. */
  async function send({ own, host, setBy }: Claimed): Promise<void> {
    let hatchetRunId: string;
    try {
      hatchetRunId = await queue.enqueue(
        RUN_TASK,
        { layer_id: own.layerId, run_id: own.id },
        {
          // One at a time from a host. A table has none, so it waits for no other's.
          [HOST_KEY]: host === null ? own.id : options.hostKey(host),
          [PERSON_KEY]: setBy ?? NOBODY,
        },
      );
    } catch (e) {
      // Hatchet may have it all the same: one that has started keeps its row, and
      // one that starts later finds its run gone.
      await giveBack(and(mine(own), isNull(s.runToken)));
      throw e;
    }
    // One that has started has written it itself.
    await db
      .update(s)
      .set({ hatchetRunId })
      .where(and(mine(own), isNull(s.hatchetRunId)));
  }

  /**
   * The team that gets the file: the one that has the layer's current file, while
   * it still manages the layer. Otherwise none, so the file is for admins only.
   */
  async function teamOf(layer: Layer): Promise<string | null> {
    if (!layer.uploadId) return null;
    const permission = (action: string) => sql`exists (select 1 from ${schema.permissions} p
      where p.team_id = ${schema.uploads}.team_id and p.layer_id = ${layer.id}::uuid
        and p.action = ${action} and p.row_filter is null)`;
    const [upload] = await db
      .select({ teamId: schema.uploads.teamId })
      .from(schema.uploads)
      .where(and(eq(schema.uploads.id, layer.uploadId), permission("read"), permission("manage")));
    return upload?.teamId ?? null;
  }

  /**
   * What a person chose when they loaded the layer's current file: the
   * coordinate system of a CSV (D-119), and the table of a file with several
   * (D-117). Without them the next file could load wrong, or not at all. They
   * mean nothing for a file of another kind.
   */
  async function choices(
    layer: Layer,
    extension: string,
  ): Promise<{ sourceTable?: string; sourceSrid?: number }> {
    if (!layer.uploadId) return {};
    const [job] = await db
      .select({ payload: schema.jobs.payload, filename: schema.uploads.filename })
      .from(schema.jobs)
      .innerJoin(schema.uploads, eq(schema.uploads.id, schema.jobs.uploadId))
      .where(
        and(
          eq(schema.jobs.uploadId, layer.uploadId),
          eq(schema.jobs.type, "vector_ingest"),
          eq(schema.jobs.status, "succeeded"),
        ),
      )
      .orderBy(desc(schema.jobs.createdAt))
      .limit(1);
    if (!job || extensionOf(job.filename) !== extension) return {};
    const payload = (job.payload ?? {}) as { source_table?: unknown; source_srid?: unknown };
    return {
      ...(typeof payload.source_table === "string" ? { sourceTable: payload.source_table } : {}),
      ...(typeof payload.source_srid === "number" ? { sourceSrid: payload.source_srid } : {}),
    };
  }

  const validator = (value: string | null) =>
    value !== null && value.length <= MAX_VALIDATOR ? value : null;

  /** Fetches the file and starts its replace; an outcome when there is nothing to replace. */
  async function reload(
    { own, schedule, layer }: Run,
    signal: AbortSignal,
    onStart: () => void,
  ): Promise<Outcome | JobRow> {
    const { url } = schedule;
    if (url === null) throw new ApiError(422, "url_required", "The schedule has no address.");
    const headers =
      schedule.headerName !== null && schedule.secretCiphertext !== null
        ? { [schedule.headerName]: options.secrets.decrypt(schedule.secretCiphertext) }
        : undefined;
    // Only while the layer has that file: its job may have failed, or someone
    // may have replaced the data since.
    const known =
      layer.uploadId !== null && schedule.fileUploadId === layer.uploadId ? schedule : undefined;
    const teamId = await teamOf(layer);
    const file = await options.downloader.download(
      url,
      {
        byAdmin: schedule.addressByAdmin,
        headers,
        unlessMatches: known,
        idleTimeoutMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
        slowest: options.slowest ?? SLOWEST,
        signal,
      },
      async (answer) => {
        onStart();
        const extension = fileExtension(url, answer);
        const kind: UploadKind = uploadKind(`file${extension}`, layer.kind);
        const stored = await uploads.receive({
          // After the layer: the address's own name may hold a secret.
          filename: `${layer.slug}${extension}`,
          contentType: "application/octet-stream",
          teamId,
          scheduleLayerId: layer.id,
          countsFor: schedule.setBy,
          body: answer.body,
          knownSha256: known?.contentSha256 ?? null,
        });
        const validators = {
          etag: validator(answer.headers.get("etag")),
          lastModified: validator(answer.headers.get("last-modified")),
        };
        return { stored, kind, extension, validators };
      },
    );
    if (file === null || file.stored === null) {
      const validators = file?.validators;
      // The data is there, but a build that didn't succeed left the old tiles.
      const build = await registry.rebuildFailed(layer.id, async (tx, job) => {
        await giveJob(tx, own, job.id);
        if (validators) await tx.update(s).set(validators).where(mine(own));
      });
      return build ?? { status: "unchanged", ...(validators ? { validators } : {}) };
    }
    const { stored, kind, extension, validators } = file;
    try {
      const chosen = kind === "vector" ? await choices(layer, extension) : {};
      signal.throwIfAborted();
      return await transact(db, async (tx) => {
        // Before the layer is locked and judged: another execution may have
        // loaded its file by now. What decides is the update below.
        const [still] = await tx.select({ id: s.runId }).from(s).where(mine(own));
        if (!still) throw new RunGone();
        const job = await uploads.recordReplace(tx, stored.id, {
          layerId: layer.id,
          kind,
          ...chosen,
        });
        const kept = await tx
          .update(s)
          .set({
            jobId: job.id,
            fileUploadId: stored.id,
            contentSha256: stored.sha256,
            ...validators,
          })
          .where(mine(own))
          .returning({ layerId: s.layerId });
        if (kept.length === 0) throw new RunGone();
        return job;
      });
    } catch (e) {
      await uploads.discard(stored.id);
      throw e;
    }
  }

  /**
   * What the Refresh button does, and a build when the layer is published. The
   * run gets its build, or its end, in the refresh's transaction, so a crash
   * can't make a refresh that worked look failed. Null: the run has ended.
   */
  async function refresh({ own, layer }: Run): Promise<JobRow | null> {
    const ok: Outcome = { status: "ok" };
    let closed: Closed | undefined;
    // The server's own right is an admin's, so nothing that no longer fits is
    // ever allowed: a table that lost a row rule's column fails the run.
    const { build } = await registry.refresh(layer.id, null, {
      rebuild: true,
      within: async (tx, job) => {
        if (job) return giveJob(tx, own, job.id);
        closed = await close(tx, own, ok);
        if (!closed) throw new RunGone();
      },
    });
    if (!build && closed) await afterwards(own, ok, closed);
    return build;
  }

  /**
   * Makes a layer again from its sources (D-253), with the rights that its recipe's owner
   * has now. A recipe that may no longer run stops for good, and the layer keeps its data.
   */
  async function remake({ own, layer }: Run): Promise<Outcome | JobRow | "later"> {
    return transact(db, async (tx) => {
      // As in reload: what decides is the update in giveJob.
      const [still] = await tx.select({ id: s.runId }).from(s).where(mine(own));
      if (!still) throw new RunGone();
      const { layer: locked } = await lockForChange(tx, null, layer.id);
      const recipe = await recipeOf(tx, layer.id);
      if (!recipe) throw new RunGone();
      const run = await recordRun(tx, jobs, options, layer.id, recipe);
      if ("job" in run) {
        await giveJob(tx, own, run.job.id);
        return run.job;
      }
      if ("later" in run) return "later";
      if (await stopRecipe(tx, layer.id, run.stop)) {
        await recordStop(tx, options.audit, locked, run.stop);
      }
      return { status: "failed", error: STOP_MESSAGES[run.stop] };
    });
  }

  /** Its job was recorded, but the process died before Hatchet had it: only one run of a job counts. */
  async function sendLeftJob({ layerId, id }: OwnRun): Promise<void> {
    const [left] = await db
      .select({ job: schema.jobs })
      .from(s)
      .innerJoin(schema.jobs, eq(schema.jobs.id, s.jobId))
      .where(
        and(
          mine({ layerId, id }),
          eq(schema.jobs.status, "queued"),
          isNull(schema.jobs.hatchetRunId),
        ),
      );
    if (left) await jobs.enqueue(left.job);
  }

  async function execute(
    own: OwnRun & { token: string },
    ctx: TaskContext,
    signal: AbortSignal,
    claimed: () => void,
  ): Promise<string> {
    const [schedule] = await db
      .update(s)
      .set({
        runToken: own.token,
        runAttempt: ctx.retries,
        hatchetRunId: ctx.runId,
        runSeenAt: sql`now()`,
      })
      .where(
        and(
          mine({ layerId: own.layerId, id: own.id }),
          isNull(s.jobId),
          // Hatchet has given up an earlier attempt: if it took the run back and
          // failed, nobody would try again.
          or(isNull(s.runAttempt), lte(s.runAttempt, ctx.retries)),
        ),
      )
      .returning();
    if (!schedule) {
      await sendLeftJob(own);
      return "gone";
    }
    claimed();
    const [found] = await db
      .select({
        layer: {
          id: schema.layers.id,
          slug: schema.layers.slug,
          kind: schema.layers.kind,
          sourceType: schema.layers.sourceType,
          uploadId: schema.layers.uploadId,
          made: hasRecipeSql(sql`${schema.layers}.id`),
        },
        free: sql<boolean>`${layerIsFree(sql`${schema.layers.id}`)}`,
      })
      .from(schema.layers)
      .where(eq(schema.layers.id, own.layerId));
    if (!found) return "gone";
    // It may have waited long for its turn, and someone replaces the data now.
    if (stopping || !found.free) {
      await giveBack(mine(own));
      return "given_back";
    }
    return work({ own, schedule, layer: found.layer }, ctx, signal);
  }

  async function work(run: Run, ctx: TaskContext, signal: AbortSignal): Promise<string> {
    const { own, schedule, layer } = run;
    let started = false;
    let result: Outcome | JobRow | "later" | null;
    try {
      signal.throwIfAborted();
      result = layer.made
        ? await remake(run)
        : layer.sourceType === "upload"
          ? await reload(run, signal, () => {
              started = true;
            })
          : await refresh(run);
    } catch (e) {
      if (e instanceof RunGone) return "gone";
      const halt = signal.aborted ? (signal.reason as Halt) : undefined;
      if (halt === "gone") return "gone";
      if (halt === "stopping") {
        // Not one that has its job: that one ends with it.
        await giveBack(mine(own));
        return "given_back";
      }
      if (halt === "cancelled") {
        return (await finish(own, { status: "cancelled" })) ? "cancelled" : "gone";
      }
      const known = failureMessage(e, started);
      const error = known ?? BROKEN;
      if (known === undefined) log(`Schedules: layer ${layer.id}: ${reason(e)}`);
      const again = known === undefined || (isConnectionFailure(e) && !schedule.runByHand);
      if (again && ctx.retries < MAX_RETRIES) {
        // The row stays running until the last try.
        if (!(await beat(own))) return "gone";
        throw new TaskTryAgain(error);
      }
      if (!(await finish(own, { status: "failed", error }))) return "gone";
      throw new TaskFailed(error);
    }
    if (result === "later") {
      await giveBack(mine(own));
      return "given_back";
    }
    if (result && !("payload" in result)) {
      return (await finish(own, result)) ? result.status : "gone";
    }
    // First, and by this execution only: if it dies now, the next one enqueues the
    // job, and the audit log still has the run once.
    await record(layer.id, schedule.setBy, "scheduled_refresh", { jobId: result?.id ?? null });
    // A replace is enqueued here, after its commit; a build already is (D-061).
    if (result && result.type !== "vector_tile_build") await jobs.enqueue(result);
    return result ? "loading" : "ok";
  }

  return {
    async round() {
      if (stopping) return;
      await giveBack(
        and(isNull(s.runToken), isNull(s.hatchetRunId), quietFor(NEVER_SENT_AFTER_SECONDS)),
      );
      while (await settle());
      await followSources(db);
      while (!stopping) {
        const claimed = await claim();
        if (!claimed) return;
        await send(claimed);
      }
    },

    async run(input, ctx) {
      const { layer_id: layerId, run_id: id } = input;
      if (typeof layerId !== "string" || typeof id !== "string") throw new TaskFailed("No run.");
      if (!UUID.test(layerId) || !UUID.test(id)) throw new TaskFailed("No run.");
      const own = { layerId, id, token: randomUUID() };
      const abort = new AbortController();
      const halt = (why: Halt) => abort.abort(why);
      const cancel = () => halt("cancelled");
      if (ctx.signal.aborted) cancel();
      ctx.signal.addEventListener("abort", cancel, { once: true });
      // Until then the row isn't this execution's, and a beat would take it for gone.
      let claimed = false;
      const beats = setInterval(() => {
        if (!claimed) return;
        // Only an answer counts: a database that is away says nothing of the run.
        beat(own).then(
          (kept) => {
            if (!kept) halt("gone");
          },
          () => {},
        );
      }, options.beatMs ?? BEAT_MS);
      beats.unref();
      const done = execute(own, ctx, abort.signal, () => {
        claimed = true;
      });
      active.set(own.token, { halt, done });
      try {
        return { outcome: await done };
      } finally {
        clearInterval(beats);
        ctx.signal.removeEventListener("abort", cancel);
        active.delete(own.token);
      }
    },

    async failLost({ signal } = {}) {
      const lost = await db
        .select({
          layerId: s.layerId,
          id: s.runId,
          token: s.runToken,
          hatchetRunId: s.hatchetRunId,
        })
        .from(s)
        .where(
          and(
            isNotNull(s.runId),
            isNull(s.jobId),
            // Without one, a round gives the run back.
            isNotNull(s.hatchetRunId),
            quietFor(LOST_AFTER_SECONDS),
          ),
        );
      let count = 0;
      for (const { layerId, id, token, hatchetRunId } of lost) {
        if (signal?.aborted) break;
        if (id === null || hatchetRunId === null) continue;
        let state: RunState;
        try {
          state = await queue.runState(hatchetRunId);
        } catch (e) {
          log(`Schedules: could not ask Hatchet about quiet runs; left as they are: ${reason(e)}`);
          break;
        }
        if (state === "active") continue;
        // Unless it has got a job or been heard of since.
        const still = and(
          isNull(s.jobId),
          eq(s.hatchetRunId, hatchetRunId),
          quietFor(LOST_AFTER_SECONDS),
        );
        if (state === "unknown" && token === null) {
          // It never started, and Hatchet has lost it, with its database perhaps.
          await giveBack(and(mine({ layerId, id }), isNull(s.runToken), still));
          continue;
        }
        const outcome: Outcome =
          state === "cancelled"
            ? { status: "cancelled" }
            : { status: "failed", error: `${APP_NAME} stopped in the middle of the run.` };
        if (await finish({ layerId, id }, outcome, still)) count++;
      }
      return count;
    },

    async stop() {
      stopping = true;
      stopTidying.abort();
      const tokens = [...active.keys()];
      const letGo: Promise<unknown>[] = [...[...active.values()].map((a) => a.done), ...tidying];
      for (const { halt } of active.values()) halt("stopping");
      // At once, not when each download has let go: storage may take its time.
      // What an execution still writes finds its token gone.
      if (tokens.length > 0) {
        letGo.push(
          giveBack(inArray(s.runToken, tokens)).catch((e: unknown) =>
            log(`Schedules: could not give back what was under way: ${reason(e)}`),
          ),
        );
      }
      let timer: NodeJS.Timeout | undefined;
      const grace = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.stopGraceMs ?? STOP_GRACE_MS);
      });
      await Promise.race([Promise.allSettled(letGo), grace]);
      clearTimeout(timer);
    },
  };
}
