/**
 * Runs the schedules (D-176), on one replica at a time: a round every half
 * minute settles the runs whose jobs have ended, and starts those that are due.
 *
 * A run is a row's `run_id`. Everything it writes holds only while the row still
 * has it, so nothing here depends on the lock: a second runner, or one that
 * comes back after losing its connection, finds its run gone and stops.
 *
 * A schedule belongs to its layer, not to who set it. It goes on when that
 * person leaves or loses the layer, because it can do nothing they could not
 * have done and gives nobody anything: it brings the same address's file into
 * the same layer, through the replace that keeps every row rule and permission.
 * Whoever manages the layer sees it and can change it or turn it off. What only
 * an admin may do, a private address, stays tied to the address an admin saved
 * and to the operator's list as it is at each run.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import { APP_NAME } from "../brand.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { reason, type TryLock } from "../maintenance.js";
import { type Downloader, type DownloadInit, OutboundError } from "../net/types.js";
import type { LayerRegistry } from "../registry/layers.js";
import { type SecretBox, SecretDecryptError } from "../secrets.js";
import {
  extensionOf,
  REPLACE_JOB_TYPES,
  type UploadKind,
  type UploadService,
  uploadKind,
} from "../uploads/service.js";
import { fileExtension } from "./file-type.js";
import { databaseNow, isStopped, MAX_FAILURES, type ScheduleRow } from "./service.js";
import { nextRun } from "./when.js";

const INTERVAL_MS = 30_000;
/** Runs at a time, one per host at most: each holds a part of its file in memory. */
const MAX_RUNS = 4;
/** How long the server at the address may say nothing. */
const IDLE_TIMEOUT_MS = 2 * 60_000;
/** A slower server would keep the others waiting for as long as a download may take. */
const SLOWEST = { bytesPerSecond: 10_000, afterMs: 60_000 };
/** A run without a job that nobody has spoken for since is dead: several rounds missed. */
const LOST_AFTER_SECONDS = 180;
/** Longer validators are not kept: the hash still tells. */
const MAX_VALIDATOR = 1000;
const MAX_ERROR = 500;

const s = schema.layerSchedules;

export interface ScheduleRunner {
  /** Starts a round now, for a run just asked for or a job just ended. */
  wake(): void;
  /**
   * Starts nothing more and gives up the downloads under way, which begin again
   * at the next start; then waits for all of it.
   */
  stop(): Promise<void>;
}

export interface ScheduleRunnerOptions {
  db: Db;
  lock: TryLock;
  downloader: Pick<Downloader, "download">;
  uploads: Pick<UploadService, "receive" | "recordReplace" | "discard" | "tidyScheduled">;
  registry: Pick<LayerRegistry, "refresh" | "rebuildFailed">;
  jobs: Pick<JobService, "enqueue">;
  secrets: Pick<SecretBox, "decrypt">;
  audit?: Pick<AuditService, "record"> | undefined;
  log?: ((message: string) => void) | undefined;
  firstDelayMs?: number | undefined;
  intervalMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
  slowest?: DownloadInit["slowest"];
}

type Layer = Pick<
  typeof schema.layers.$inferSelect,
  "id" | "slug" | "kind" | "sourceType" | "uploadId"
>;

interface Run {
  id: string;
  schedule: ScheduleRow;
  layer: Layer;
}

type Outcome =
  | {
      status: "ok" | "unchanged" | "cancelled";
      validators?: Pick<ScheduleRow, "etag" | "lastModified">;
    }
  | { status: "failed"; error: string };

interface OwnRun {
  layerId: string;
  id: string;
}

/** A row whose run has ended, as it was, and whether that stopped the schedule. */
interface Closed {
  row: ScheduleRow;
  stops: boolean;
}

/** The run's row is no longer its own: turned off, or taken for dead. */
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

/** Whose server a run waits for; null for a registered table. */
const hostnameOf = (url: string | null): string | null =>
  url !== null && URL.canParse(url) ? new URL(url).hostname : null;

export function startSchedules(options: ScheduleRunnerOptions): ScheduleRunner {
  const { db, uploads, registry, jobs } = options;
  const log = options.log ?? (() => {});
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  /** The runs this process is working on. */
  const active = new Map<
    string,
    { host: string | null; abort: AbortController; done: Promise<void> }
  >();
  /** Deletions of old files: nothing waits for them but the end. */
  const tidying = new Set<Promise<void>>();
  const stopTidying = new AbortController();
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let round: Promise<void> | undefined;
  let again = false;
  let release: (() => Promise<void>) | undefined;

  const mine = (run: OwnRun) => and(eq(s.layerId, run.layerId), eq(s.runId, run.id));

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
  async function close(tx: DbOrTx, run: OwnRun, outcome: Outcome): Promise<Closed | undefined> {
    const failed = outcome.status === "failed";
    const [row] = await tx.select().from(s).where(mine(run)).for("update");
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

  async function finish(run: OwnRun, outcome: Outcome): Promise<void> {
    const closed = await transact(db, (tx) => close(tx, run, outcome));
    await afterwards(run, outcome, closed);
  }

  async function afterwards(
    run: OwnRun,
    outcome: Outcome,
    ended: Closed | undefined,
  ): Promise<void> {
    if (outcome.status === "failed")
      log(`Schedules: the run of layer ${run.layerId} failed: ${outcome.error}`);
    if (ended?.stops) {
      await record(run.layerId, ended.row.setBy, "schedule_stopped", { failures: MAX_FAILURES });
    }
    const worked = outcome.status === "ok" || outcome.status === "unchanged";
    if (ended?.row.fileUploadId && worked) tidy(run.layerId, ended.row.fileUploadId);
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

  /** Says that the runs of this process are alive, and ends those that aren't theirs any more. */
  async function beat(): Promise<void> {
    const ids = [...active.keys()];
    if (ids.length === 0) return;
    const kept = await db
      .update(s)
      .set({ runSeenAt: sql`now()` })
      .where(inArray(s.runId, ids))
      .returning({ id: s.runId });
    const found = new Set(kept.map((k) => k.id));
    for (const id of ids) if (!found.has(id)) active.get(id)?.abort.abort();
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

  /** The outcome of a run is its last job's. */
  async function settle(): Promise<void> {
    const ended = await db
      .select({
        layerId: s.layerId,
        id: s.runId,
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
    for (const { layerId, id, type, status, error, result } of ended) {
      if (id === null) continue;
      if (type === "vector_ingest" && status === "succeeded") {
        if (await goOnWithBuild({ layerId, id }, result)) {
          // It may have ended already.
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
      await finish({ layerId, id }, outcome);
    }
    // Without a job, and its process gone.
    const lost = await db
      .select({ layerId: s.layerId, id: s.runId })
      .from(s)
      .where(
        and(
          isNotNull(s.runId),
          isNull(s.jobId),
          or(
            isNull(s.runSeenAt),
            lt(s.runSeenAt, sql`now() - make_interval(secs => ${LOST_AFTER_SECONDS})`),
          ),
        ),
      );
    for (const { layerId, id } of lost) {
      if (id === null) continue;
      const error = `${APP_NAME} stopped in the middle of the run.`;
      await finish({ layerId, id }, { status: "failed", error });
    }
  }

  /** Takes the runs that are due, the longest waiting first. One missed for days is due once. */
  async function claim(limit: number): Promise<Run[]> {
    const isDue = and(
      isNull(s.runId),
      or(isNotNull(s.runRequestedAt), and(s.enabled, sql`${s.nextRunAt} <= now()`)),
      // It waits for a replace or a build that is going on (D-116).
      sql`not exists (select 1 from ${schema.jobs} j where j.layer_id = ${s.layerId}
        and j.type = any(${sql.param(REPLACE_JOB_TYPES)}::text[])
        and j.status in ('queued', 'running'))`,
    );
    const waiting = await db
      .select({ layerId: s.layerId, url: s.url })
      .from(s)
      .where(isDue)
      .orderBy(asc(sql`coalesce(${s.runRequestedAt}, ${s.nextRunAt})`), asc(s.layerId));
    // One slow server then holds up nobody but its own.
    const busy = new Set([...active.values()].map((a) => a.host));
    const chosen: string[] = [];
    for (const { layerId, url } of waiting) {
      if (chosen.length === limit) break;
      const host = hostnameOf(url);
      if (host !== null && busy.has(host)) continue;
      busy.add(host);
      chosen.push(layerId);
    }
    if (chosen.length === 0) return [];
    return transact(db, async (tx) => {
      const due = await tx
        .select()
        .from(s)
        .where(and(inArray(s.layerId, chosen), isDue))
        .for("update", { skipLocked: true });
      if (due.length === 0) return [];
      const layers = await tx
        .select({
          id: schema.layers.id,
          slug: schema.layers.slug,
          kind: schema.layers.kind,
          sourceType: schema.layers.sourceType,
          uploadId: schema.layers.uploadId,
        })
        .from(schema.layers)
        .where(
          inArray(
            schema.layers.id,
            due.map((d) => d.layerId),
          ),
        );
      const now = await databaseNow(tx);
      const runs: Run[] = [];
      for (const schedule of due) {
        const layer = layers.find((l) => l.id === schedule.layerId);
        if (!layer) continue;
        const id = randomUUID();
        await tx
          .update(s)
          .set({
            runId: id,
            runSeenAt: sql`now()`,
            runRequestedAt: null,
            nextRunAt: schedule.enabled ? nextRun(schedule, now) : null,
            lastRunAt: now,
            lastStatus: "running",
            lastError: null,
            lastEndedAt: null,
            // The last run's: this one has none yet.
            jobId: null,
          })
          .where(eq(s.layerId, schedule.layerId));
        runs.push({ id, schedule, layer });
      }
      return runs;
    });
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
    { id, schedule, layer }: Run,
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
      const own = { layerId: layer.id, id };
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
          .where(mine({ layerId: layer.id, id }))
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
  async function refresh({ id, layer }: Run): Promise<JobRow | null> {
    const own = { layerId: layer.id, id };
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
    if (!build) await afterwards(own, ok, closed);
    return build;
  }

  async function work(run: Run, signal: AbortSignal): Promise<void> {
    const { id, schedule, layer } = run;
    const own = { layerId: layer.id, id };
    let started = false;
    let result: Outcome | JobRow | null;
    try {
      result =
        layer.sourceType === "upload"
          ? await reload(run, signal, () => {
              started = true;
            })
          : await refresh(run);
    } catch (e) {
      if (e instanceof RunGone) return;
      if (signal.aborted) {
        // Stopping: the next start takes it up again. Not one that is
        // gone, or that has its job: that one ends with it.
        await db
          .update(s)
          .set({ runId: null, runSeenAt: null, lastStatus: null, runRequestedAt: sql`now()` })
          .where(and(mine(own), isNull(s.jobId)));
        return;
      }
      const error = failureMessage(e, started);
      if (error === undefined) log(`Schedules: layer ${layer.id}: ${reason(e)}`);
      await finish(own, {
        status: "failed",
        error: error ?? `Something went wrong in ${APP_NAME}. The server's log says more.`,
      });
      return;
    }
    if (result && !("payload" in result)) return finish(own, result);
    // A replace is enqueued here, after its commit; a build already is (D-061).
    if (result && result.type !== "vector_tile_build") await jobs.enqueue(result);
    await record(layer.id, schedule.setBy, "scheduled_refresh", { jobId: result?.id ?? null });
  }

  function start(run: Run): void {
    const abort = new AbortController();
    const done = work(run, abort.signal)
      // The row keeps the run: with its job, or for a later round to call it lost.
      .catch((e: unknown) => log(`Schedules: a run of layer ${run.layer.id} broke: ${reason(e)}`))
      .finally(() => {
        active.delete(run.id);
        wake();
      });
    active.set(run.id, { host: hostnameOf(run.schedule.url), abort, done });
  }

  async function runRound(): Promise<void> {
    try {
      // Held while runs are under way, so that another replica starts none.
      release ??= (await options.lock()) ?? undefined;
      if (!release) return;
      await beat();
      await settle();
      const free = MAX_RUNS - active.size;
      if (free > 0 && !stopping) for (const run of await claim(free)) start(run);
    } catch (e) {
      log(`Schedules: a round failed: ${reason(e)}`);
    } finally {
      if (active.size === 0 && release) {
        const free = release;
        release = undefined;
        await free();
      }
    }
  }

  function schedule(delayMs: number): void {
    clearTimeout(timer);
    if (stopping) return;
    timer = setTimeout(tick, delayMs);
    timer.unref();
  }

  function tick(): void {
    if (round) {
      again = true;
      return;
    }
    again = false;
    round = runRound().finally(() => {
      round = undefined;
      schedule(again ? 0 : intervalMs);
    });
  }

  function wake(): void {
    if (!stopping) tick();
  }

  schedule(options.firstDelayMs ?? intervalMs);
  return {
    wake,
    async stop() {
      stopping = true;
      clearTimeout(timer);
      stopTidying.abort();
      await round;
      for (const { abort } of active.values()) abort.abort();
      await Promise.all([...[...active.values()].map((a) => a.done), ...tidying]);
      await release?.();
      release = undefined;
    },
  };
}
