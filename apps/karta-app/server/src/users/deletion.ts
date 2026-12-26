/**
 * Deleting a person together with the data that is theirs alone (D-197).
 *
 * 1. In one transaction: what goes is compared with what the admin was shown,
 *    the approval is stored, the account is disabled, and its sessions and
 *    personal keys end.
 * 2. Jobs, uploads and schedules on what goes are stopped.
 * 3. Maps, layers and files go, each in a transaction of its own through the
 *    same service as by hand, then exports, the team and the account.
 *
 * Nothing goes that was not approved. Each deletion judges its item again under
 * the item's lock, and holds the approval's row while it does: without that
 * row, or with another one in it, nothing more is deleted.
 *
 * The approval outlives a request, so the same request goes on after a failure:
 * what is left must then be a part of what was approved. Anything new, such as
 * a layer that someone gave the team since, needs a fresh look. It is a row of
 * `instance_settings`, and goes with the account, or when an admin enables the
 * account again. A request that only means to go on says so (`goOn`), so that it
 * never begins what an admin has ended.
 *
 * A request works for some seconds, then answers that there is more to do
 * (rule 11), and the same request goes on.
 */
import { and, eq, gt, sql } from "drizzle-orm";
import type { AuditEntry, AuditService } from "../audit/service.js";
import type { CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import type { MapActor, MapService } from "../maps/service.js";
import { isAdminNow } from "../permissions/manage.js";
import { reason } from "../reason.js";
import type { LayerRegistry } from "../registry/layers.js";
import { UUID } from "../teams/members.js";
import type { TeamService } from "../teams/service.js";
import type { UploadService } from "../uploads/service.js";
import { turnOffWebhooksOf } from "../webhooks/turn-off.js";
import {
  type Approval,
  approvalKey,
  forgetApproval,
  type Gone,
  type Kind,
  readApproval,
  writeApproval,
} from "./approval.js";
import {
  fileGoesNow,
  layerNow,
  madeByJobs,
  mapOpenNow,
  openJobs,
  type PersonData,
  type PersonDataJson,
  personData,
  useOf,
} from "./data.js";
import { lockUser } from "./lock.js";
import { cannotChangeSelf, lastAdmin, userNotFound } from "./service.js";

/** How long a request works before it answers that there is more to do. */
const BUDGET_MS = 15_000;
const MAX_ROUNDS = 10;
/** Names of each kind in the audit log, and their length. */
const MAX_NAMES = 20;
const MAX_NAME = 100;

export interface DeletedJson {
  layers: number;
  maps: number;
  files: number;
  fileBytes: number;
}

export type PersonDeletionResult =
  | { status: "deleted"; deleted: DeletedJson }
  /** The same request goes on. */
  | { status: "unfinished"; left: { layers: number; maps: number; files: number } };

export interface PersonDeletionInput {
  /** `fingerprint` of what the admin was shown. */
  fingerprint: string;
  /** Other people's maps may lose layers. */
  othersMaps: boolean;
  /** Only go on with a deletion that has begun, never begin one. */
  goOn: boolean;
  /** Also turn off the webhooks they set up, as the account is disabled (D-224). */
  turnOffWebhooks?: boolean | undefined;
}

export type DeletingAdmin = Pick<CurrentUser, "id" | "email" | "isAdmin" | "key">;

export interface PersonDataService {
  get(id: string): Promise<PersonDataJson>;
  /**
   * 409 data_changed when what would go isn't what the fingerprint names, 409
   * used_by_others without `othersMaps`, 409 deletion_ended when an admin has
   * ended it meanwhile, 503 deletion_stopped when a step failed.
   */
  remove(
    id: string,
    input: PersonDeletionInput,
    admin: DeletingAdmin,
  ): Promise<PersonDeletionResult>;
}

export interface PersonDataOptions {
  registry: Pick<LayerRegistry, "remove">;
  maps: Pick<MapService, "remove">;
  uploads: Pick<UploadService, "abort" | "delete">;
  teams: Pick<TeamService, "remove">;
  jobs: Pick<JobService, "cancel" | "retry" | "enqueue">;
  audit: Pick<AuditService, "record">;
  log?: ((message: string) => void) | undefined;
  budgetMs?: number | undefined;
}

const dataChanged = (started: boolean) =>
  new ApiError(
    409,
    "data_changed",
    started
      ? "What would be deleted changed since you looked. The account is disabled and part of its data may be gone. Look again, then decide about the rest."
      : "What would be deleted changed since you looked. Nothing was deleted. Look again, then decide.",
    { started },
  );

const deletionEnded = () =>
  new ApiError(
    409,
    "deletion_ended",
    "The deletion was ended, because an admin enabled the user. What is left stays. Look again if you still want to delete them.",
  );

const adminRequired = () => new ApiError(403, "admin_required", "Only admins can do this.");

/** The item is not to be deleted any more. */
class LeaveIt extends Error {}
/** Something is left after all: look again. */
class NotEmpty extends Error {}

/** What an item says that is gone, or that changed just now: the next round sees how it is. */
const PASSED = [
  "layer_not_found",
  "map_not_found",
  "upload_not_found",
  "upload_not_pending",
  "upload_pending",
  "upload_in_use",
];
const isPassed = (e: unknown) =>
  e instanceof LeaveIt || (e instanceof ApiError && PASSED.includes(e.code));

const shorten = (name: string) =>
  name.length > MAX_NAME ? `${[...name].slice(0, MAX_NAME - 1).join("")}…` : name;

export function createPersonDataService(db: Db, options: PersonDataOptions): PersonDataService {
  const { registry, maps, uploads, teams, jobs, audit } = options;
  const log = options.log ?? (() => {});
  const budgetMs = options.budgetMs ?? BUDGET_MS;

  /** Everything from the same moment. */
  const look = (userId: string): Promise<PersonData> =>
    db.transaction((tx) => personData(tx, userId), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });

  /**
   * Whether all of this was approved. What has come out of something approved
   * counts too: a layer that a load made before it could be cancelled, and a
   * file that the schedule of an approved layer was fetching.
   */
  async function isApproved(
    tx: DbOrTx,
    data: PersonData,
    { approved }: Approval,
  ): Promise<boolean> {
    const [layers, files, theirMaps, making, uses, open] = [
      new Set(approved.layers),
      new Set(approved.files),
      new Set(approved.maps),
      new Set(approved.jobs),
      new Set(approved.uses),
      new Set(approved.open),
    ];
    const newLayers = data.layers.filter(
      (l) => !layers.has(l.id) && !(l.uploadId !== null && files.has(l.uploadId)),
    );
    if (newLayers.length > 0) {
      const ids = newLayers.map((l) => l.id);
      if ((await madeByJobs(tx, ids, approved.jobs)).size < ids.length) return false;
    }
    return (
      data.maps.every((m) => theirMaps.has(m.id)) &&
      data.files.every(
        (f) => files.has(f.id) || (f.scheduleLayerId !== null && layers.has(f.scheduleLayerId)),
      ) &&
      data.jobs.every((j) => making.has(j.id) || (j.uploadId !== null && files.has(j.uploadId))) &&
      data.otherMaps.every((m) => m.layers.every((l) => uses.has(useOf(m.id, l.id)))) &&
      data.open.every((mark) => open.has(mark))
    );
  }

  const entry = (
    admin: DeletingAdmin,
    what: Pick<AuditEntry, "action" | "entityType" | "entityId" | "title" | "details">,
  ): AuditEntry => ({
    actorId: admin.id,
    actorLabel: admin.email,
    method: "DELETE",
    route: "/api/users/:id",
    status: 200,
    key: admin.key,
    ...what,
  });

  /** Checks and stores the approval, and shuts the person out. */
  function begin(
    id: string,
    input: PersonDeletionInput,
    admin: DeletingAdmin,
  ): Promise<{ email: string; data: PersonData }> {
    return transact(db, async (tx) => {
      const locked = UUID.test(id) ? await lockUser(tx, id) : undefined;
      if (!locked) throw userNotFound(id);
      if (!(await isAdminNow(tx, admin))) throw adminRequired();
      const { target, otherAdmins } = locked;
      if (target.id === admin.id) throw cannotChangeSelf();
      if (target.status === "active" && can(target, "administer") && otherAdmins === 0)
        throw lastAdmin();

      const before = await readApproval(tx, id);
      if (input.goOn && !before) throw deletionEnded();
      if (input.goOn && before?.fingerprint !== input.fingerprint) throw dataChanged(true);
      const data = await personData(tx, id);
      const goesOn = before?.fingerprint === input.fingerprint;
      if (goesOn ? !(await isApproved(tx, data, before)) : data.fingerprint !== input.fingerprint)
        throw dataChanged(before !== undefined);
      if (data.otherMaps.length > 0 && !input.othersMaps) {
        throw new ApiError(
          409,
          "used_by_others",
          `Other people's maps use these layers and would lose them (${data.otherMaps.length}). Confirm that too.`,
          { otherMaps: data.otherMaps },
        );
      }
      if (!goesOn) {
        const nothing = (): Gone => ({ count: 0, names: [] });
        const ids = (list: { id: string }[]) => list.map((x) => x.id);
        await writeApproval(tx, id, {
          fingerprint: data.fingerprint,
          startedAt: new Date().toISOString(),
          approved: {
            layers: ids(data.layers),
            maps: ids(data.maps),
            files: ids(data.files),
            jobs: ids(data.jobs),
            uses: data.otherMaps.flatMap((m) => m.layers.map((l) => useOf(m.id, l.id))),
            open: data.open,
          },
          gone: before?.gone ?? {
            layers: nothing(),
            maps: nothing(),
            files: nothing(),
            fileBytes: 0,
          },
          tables: before?.tables ?? [],
        });
        await audit.record(
          entry(admin, {
            action: "delete_with_data",
            entityType: "user",
            entityId: id,
            title: target.email,
            details: {
              layers: data.layers.length,
              maps: data.maps.length,
              files: data.files.length,
              otherMaps: data.otherMaps.length,
            },
          }),
          tx,
        );
      }

      if (target.status !== "disabled") {
        await tx
          .update(schema.users)
          .set({ status: "disabled", updatedAt: new Date() })
          .where(eq(schema.users.id, id));
      }
      if (input.turnOffWebhooks) await turnOffWebhooksOf(tx, audit, target, admin, "DELETE");
      await tx.delete(schema.sessions).where(eq(schema.sessions.userId, id));
      const keys = await tx
        .delete(schema.apiKeys)
        .where(and(eq(schema.apiKeys.userId, id), eq(schema.apiKeys.kind, "personal")))
        .returning({ id: schema.apiKeys.id });
      for (const key of keys) {
        await notifyCatalog(tx, { entity: "api_key", id: key.id, action: "delete" });
      }
      await notifyCatalog(tx, { entity: "user", id, action: "update" });
      return { email: target.email, data };
    });
  }

  return {
    async get(id) {
      const [person] = UUID.test(id)
        ? await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, id))
        : [];
      if (!person) throw userNotFound(id);
      const data = await look(person.id);
      const { jobs: _, members: __, open: ___, layers, files, ...rest } = data;
      return {
        ...rest,
        layers: layers.map(({ id, slug, title, visibility, sourceType, readers }) => ({
          id,
          slug,
          title,
          visibility,
          sourceType,
          readers,
        })),
        files: files.map(({ id, filename, size, pending }) => ({ id, filename, size, pending })),
      };
    },

    async remove(givenId, input, admin) {
      const id = givenId.toLowerCase();
      const until = Date.now() + budgetMs;
      const { email, ...begun } = await begin(id, input, admin);
      let { data } = begun;
      const actor: MapActor = {
        id: admin.id,
        isAdmin: true,
        key: admin.key,
        teamIds: [],
        unreadable: async () => [],
      };
      let step = "looking at what is left";
      let worked = false;
      /** Whether the request has used its time; never before it got something done. */
      const isOver = () => worked && Date.now() >= until;

      /** In each transaction that deletes: the admin and the approval still stand. */
      async function hold(tx: DbOrTx): Promise<Approval> {
        if (!(await isAdminNow(tx, admin))) throw adminRequired();
        const approval = await readApproval(tx, id);
        if (approval?.fingerprint === input.fingerprint) return approval;
        const [person] = await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(eq(schema.users.id, id));
        // Another request finished it, an admin enabled the account, or one looked again.
        if (!person) throw userNotFound(id);
        throw approval ? dataChanged(true) : deletionEnded();
      }

      /** Notes in the approval and in the audit log that an item goes, in its transaction. */
      async function note(
        tx: DbOrTx,
        approval: Approval,
        kind: Kind,
        item: { type: string; id: string; name: string },
        details: Record<string, unknown> = {},
      ): Promise<void> {
        const gone = approval.gone[kind];
        gone.count++;
        if (gone.names.length < MAX_NAMES) gone.names.push(shorten(item.name));
        await writeApproval(tx, id, approval);
        await audit.record(
          entry(admin, {
            action: "delete",
            entityType: item.type,
            entityId: item.id,
            title: item.name,
            details: { withUser: { id, email }, ...details },
          }),
          tx,
        );
      }

      /** One item; no error when it was gone already, or stays after all. */
      async function attempt(work: () => Promise<unknown>): Promise<void> {
        try {
          await work();
        } catch (e) {
          if (!isPassed(e)) throw e;
        } finally {
          worked = true;
        }
      }

      /** Under the layer's lock: it still goes, and nobody has it whom nobody spoke of. */
      async function judgeLayer(tx: DbOrTx, layerId: string, approval: Approval): Promise<void> {
        const now = await layerNow(tx, { userId: id, teamId: data.team?.id ?? null, layerId });
        if (!now.goes) throw new LeaveIt();
        const { uses, open } = approval.approved;
        if (!now.uses.every((use) => uses.includes(use))) throw dataChanged(true);
        if (!now.open.every((mark) => open.includes(mark))) throw dataChanged(true);
      }

      /** The layer's schedule fetched the file, and it goes with the layer. */
      async function isFetched(tx: DbOrTx, fileId: string, layerId: string): Promise<boolean> {
        const [file] = await tx
          .select({ for: schema.uploads.scheduleLayerId })
          .from(schema.uploads)
          .where(eq(schema.uploads.id, fileId));
        return file?.for === layerId && (await fileGoesNow(tx, data.team?.id ?? null, fileId));
      }

      const lockLayer = (tx: DbOrTx, layerId: string) =>
        tx
          .select({ id: schema.layers.id })
          .from(schema.layers)
          .where(eq(schema.layers.id, layerId))
          .for("update");

      /**
       * The worker drops the tables: jobs that failed or were never queued are sent
       * again. False when there is no time left.
       */
      async function sendDrops(): Promise<boolean> {
        const { rows } = await db.execute<{ id: string }>(sql`
          select j.id from karta.jobs j
          join karta.instance_settings a on a.key = ${approvalKey(id)}
          where j.type = 'drop_uploaded_table' and a.value -> 'tables' ? (j.payload ->> 'table')
            and (j.status = 'failed' or (j.status = 'queued' and j.hatchet_run_id is null))
          order by j.created_at, j.id`);
        for (const { id: jobId } of rows) {
          if (isOver()) return false;
          const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
          if (!job) continue;
          const sent = job.status === "failed" ? jobs.retry(jobId, "system") : jobs.enqueue(job);
          mustBeQueued(
            await sent.catch((e: unknown) => {
              // Another request sent it.
              if (e instanceof ApiError) return undefined;
              throw e;
            }),
          );
          worked = true;
        }
        return true;
      }

      function mustBeQueued(job: JobRow | undefined): void {
        if (job?.status === "failed") throw new Error(job.error ?? "The job failed.");
      }

      const deleteFile = (file: PersonData["files"][number], how: "abort" | "delete") =>
        attempt(() =>
          uploads[how](file.id, admin, {
            within: async (tx, upload) => {
              const approval = await hold(tx);
              if (!(await fileGoesNow(tx, data.team?.id ?? null, file.id))) throw new LeaveIt();
              approval.gone.fileBytes += upload.size;
              await note(tx, approval, "files", {
                type: "upload",
                id: file.id,
                name: upload.filename,
              });
            },
          }),
        );

      /** Its members, permissions and shares go with it; under its lock nothing new comes in. */
      async function deleteTeam(team: { id: string; name: string }): Promise<void> {
        try {
          await teams.remove(team.id, {
            within: async (tx) => {
              await hold(tx);
              const now = await personData(tx, id);
              if (now.layers.length + now.files.length + now.jobs.length > 0) throw new NotEmpty();
              await audit.record(
                entry(admin, {
                  action: "delete",
                  entityType: "team",
                  entityId: team.id,
                  title: team.name,
                  details: { withUser: { id, email } },
                }),
                tx,
              );
            },
          });
        } catch (e) {
          if (!(e instanceof ApiError && e.code === "team_not_found")) throw e;
        }
      }

      function deleteAccount(): Promise<DeletedJson> {
        return transact(db, async (tx) => {
          if (!(await lockUser(tx, id))) throw userNotFound(id);
          const { gone } = await hold(tx);
          const now = await personData(tx, id);
          if (now.team || now.maps.length > 0) throw new NotEmpty();
          await forgetApproval(tx, id);
          // Accounts and links cascade; what they did elsewhere keeps a null user.
          await tx.delete(schema.users).where(eq(schema.users.id, id));
          await notifyCatalog(tx, { entity: "user", id, action: "delete" });
          await audit.record(
            entry(admin, {
              action: "delete",
              entityType: "user",
              entityId: id,
              title: email,
              details: { withData: true, ...gone },
            }),
            tx,
          );
          return {
            layers: gone.layers.count,
            maps: gone.maps.count,
            files: gone.files.count,
            fileBytes: gone.fileBytes,
          };
        });
      }

      async function unfinished(): Promise<PersonDeletionResult> {
        // Never "go on" to a deletion that has been ended.
        await transact(db, hold);
        const now = await look(id);
        const left = {
          layers: now.layers.length,
          maps: now.maps.length,
          files: now.files.length,
        };
        return { status: "unfinished", left };
      }

      try {
        // One round is enough unless something happens meanwhile, such as a load that ends.
        for (let round = 1; ; round++) {
          if (round > MAX_ROUNDS) throw new Error("There is always something left.");
          const approval = await transact(db, hold);
          if (!(await isApproved(db, data, approval))) throw dataChanged(true);

          step = "cancelling jobs";
          for (const { id: jobId, layerId } of await openJobs(db, data, id)) {
            if (isOver()) return await unfinished();
            const within = async (tx: DbOrTx) => {
              if (layerId) await lockLayer(tx, layerId);
              const approval = await hold(tx);
              if (layerId) await judgeLayer(tx, layerId, approval);
            };
            await jobs.cancel(jobId, "system", { within }).catch((e: unknown) => {
              // It ended by itself meanwhile; the next round sees what it made.
              const over = ["job_not_cancellable", "job_not_found"];
              const passed =
                e instanceof LeaveIt || (e instanceof ApiError && over.includes(e.code));
              if (!passed) throw e;
            });
            worked = true;
          }
          step = "stopping schedules";
          for (const layer of data.layers.filter((l) => l.scheduled)) {
            if (isOver()) return await unfinished();
            await attempt(() =>
              transact(db, async (tx) => {
                await lockLayer(tx, layer.id);
                await judgeLayer(tx, layer.id, await hold(tx));
                // A download under way finds its row gone and gives up its file.
                await tx
                  .delete(schema.layerSchedules)
                  .where(eq(schema.layerSchedules.layerId, layer.id));
              }),
            );
          }
          step = "aborting uploads";
          for (const file of data.files.filter((f) => f.pending)) {
            if (isOver()) return await unfinished();
            await deleteFile(file, "abort");
          }
          step = "dropping the tables of deleted layers";
          if (!(await sendDrops())) return await unfinished();

          step = "deleting maps";
          for (const map of data.maps) {
            if (isOver()) return await unfinished();
            await attempt(() =>
              maps.remove(map.id, actor, {
                within: async (tx, row) => {
                  const approval = await hold(tx);
                  if (row.ownerId !== id) throw new LeaveIt();
                  const open = await mapOpenNow(tx, data.team?.id ?? null, row);
                  if (!open.every((mark) => approval.approved.open.includes(mark))) {
                    throw dataChanged(true);
                  }
                  await note(tx, approval, "maps", { type: "map", id: row.id, name: row.title });
                },
              }),
            );
          }
          step = "deleting layers";
          for (const { id: layerId } of data.layers) {
            if (isOver()) return await unfinished();
            await attempt(async () => {
              const drop = await registry.remove(layerId, admin, {
                within: async (tx, layer) => {
                  const approval = await hold(tx);
                  await judgeLayer(tx, layerId, approval);
                  // Deleting the layer takes its schedule's mark off its file, so the
                  // approval says from here on that the file goes too.
                  if (layer.uploadId !== null && (await isFetched(tx, layer.uploadId, layerId))) {
                    const { files } = approval.approved;
                    if (!files.includes(layer.uploadId)) files.push(layer.uploadId);
                  }
                  if (layer.sourceType === "upload" && layer.sourceTable !== null) {
                    approval.tables.push(layer.sourceTable);
                  }
                  await note(tx, approval, "layers", {
                    type: "layer",
                    id: layerId,
                    name: layer.title,
                  });
                },
              });
              mustBeQueued(drop);
            });
          }
          step = "deleting files";
          for (const file of data.files.filter((f) => !f.pending)) {
            if (isOver()) return await unfinished();
            await deleteFile(file, "delete");
          }

          step = "looking at what is left";
          data = await look(id);
          if (data.layers.length + data.maps.length + data.files.length + data.jobs.length > 0) {
            if (isOver()) return await unfinished();
            continue;
          }

          step = "ending exports";
          await transact(db, async (tx) => {
            await hold(tx);
            await tx
              .update(schema.exports)
              .set({ expiresAt: sql`now()` })
              .where(
                and(eq(schema.exports.requestedBy, id), gt(schema.exports.expiresAt, sql`now()`)),
              );
          });
          if (!(await sendDrops())) return await unfinished();
          try {
            step = "deleting the team";
            if (data.team) await deleteTeam(data.team);
            step = "deleting the account";
            return { status: "deleted", deleted: await deleteAccount() };
          } catch (e) {
            if (!(e instanceof NotEmpty)) throw e;
            data = await look(id);
          }
        }
      } catch (e) {
        const mine = ["data_changed", "deletion_ended", "user_not_found", "admin_required"];
        if (e instanceof ApiError && mine.includes(e.code)) throw e;
        log(`Deleting person ${id} with their data stopped while ${step}: ${reason(e)}`);
        throw new ApiError(
          503,
          "deletion_stopped",
          `The deletion stopped while ${step}. The account is disabled, and part of its data may be gone. Delete it again in the same way to go on.`,
          { step },
        );
      }
    },
  };
}
