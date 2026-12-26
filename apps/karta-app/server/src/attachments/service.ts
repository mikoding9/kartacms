/**
 * Photos and PDFs on features (D-186, D-187), for the panel: listing, adding,
 * describing, ordering, deleting and bringing back.
 *
 * - Whoever may edit the feature changes them: every change starts as an edit
 *   does (`FeatureEditService.target`: the layer's lock, `write`, both row
 *   rules, no replace under way), and the feature must be there and editable.
 * - The files go straight between the browser and storage (D-059). One is
 *   `pending` until it has arrived, `processing` until the worker has looked at
 *   it, then `ready` or `failed`.
 * - It isn't an edit of the feature: no edit log, no new revision.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { structuralEditBlock } from "../data/editable.js";
import { hasPlainTable } from "../data/plain-tables.js";
import { featureIdInfo, keyParam, keyText, parseKey, source } from "../data/query.js";
import {
  type EditUser,
  type FeatureEditService,
  itemNotFound,
  keyOf,
  layerNotFound,
  layerRights,
  notEditable,
  ruleSql,
  type TargetUse,
  type Tx,
  UUID,
  type WriteTarget,
} from "../data/write.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { JobService } from "../jobs/service.js";
import { signedSeconds } from "../keys/use.js";
import { reason } from "../reason.js";
import type { Storage } from "../storage/types.js";
import { assertRoom, giveAddress, type StorageLimit } from "../uploads/limit.js";
import {
  belongsSql,
  dataToken,
  givenUpSql,
  IMPORT_MAX_FILES,
  type LayerData,
  layerData,
  liveSql,
  UPLOAD_URL_SECONDS,
} from "./data.js";
import { checkFile, fileTooLarge, type NewFile } from "./files.js";
import {
  type AttachmentJson,
  type AttachmentView,
  attachmentJson,
  findAttachments,
  shownSql,
} from "./list.js";

const a = schema.attachments;

export interface AttachmentSettings {
  maxBytes: number;
  perFeature: number;
  /** Of a zip that brings many (D-190). */
  importMaxFiles: number;
}

export interface AttachmentService {
  /** The limits, for a form that checks a file before sending it. */
  settings(): AttachmentSettings;
  /** A feature's attachments; none when `data` is of other data than the layer has now. */
  list(
    user: EditUser,
    layerId: string,
    fid: string,
    data: string,
    options?: { deleted?: boolean | undefined },
  ): Promise<AttachmentJson[]>;
  /** Records a file and signs the address to send it to. */
  create(
    user: EditUser,
    layerId: string,
    fid: string,
    input: NewFile & { data: string; caption: string | null },
  ): Promise<{
    attachment: AttachmentJson;
    upload: { url: string; headers: { "Content-Type": string }; expiresAt: string };
  }>;
  /** The file has arrived: checks its size and starts the job. `started` is false when it was. */
  complete(
    user: EditUser,
    layerId: string,
    id: string,
  ): Promise<{ attachment: AttachmentJson; started: boolean }>;
  setCaption(
    user: EditUser,
    layerId: string,
    id: string,
    caption: string | null,
  ): Promise<AttachmentJson>;
  /** Puts the feature's live attachments in this order; `ids` names each of them once. */
  setOrder(
    user: EditUser,
    layerId: string,
    fid: string,
    data: string,
    ids: string[],
  ): Promise<AttachmentJson[]>;
  /** Hides it, to be cleaned up later; `forGood` deletes the files now. */
  remove(
    user: EditUser,
    layerId: string,
    id: string,
    options: { forGood: boolean },
  ): Promise<{ filename: string }>;
  restore(user: EditUser, layerId: string, id: string): Promise<AttachmentJson>;
  /** A signed address of the file as it came. */
  original(user: EditUser, layerId: string, id: string): Promise<string>;
  /** How many live attachments the layer has, and their bytes. The route checks who asks. */
  summary(layerId: string): Promise<{ count: number; bytes: number }>;
}

const notFound = (id: string) =>
  new ApiError(404, "attachment_not_found", `No photo or file with id ${id} in this layer.`);

const dataReplaced = () =>
  new ApiError(
    409,
    "data_replaced",
    "The layer's data was replaced since you opened this feature. Reload the page.",
  );

/** One feature of a layer, settled for a change of its attachments. */
interface Feature {
  t: WriteTarget;
  data: LayerData;
  featureId: string;
}

export function createAttachmentService(
  db: Db,
  options: {
    dataSchema: string;
    edits: Pick<FeatureEditService, "target">;
    jobs: Pick<JobService, "record" | "enqueue">;
    storage: Pick<Storage, "presignPut" | "presignGet" | "head" | "delete">;
    maxBytes: number;
    perFeature: number;
    signedUrlTtlSeconds: number;
    log?: ((message: string) => void) | undefined;
  } & StorageLimit,
): AttachmentService {
  const { storage, jobs, maxBytes, perFeature } = options;
  const log = options.log ?? ((m: string) => console.warn(`[karta-app] ${m}`));

  const toJson = (view: AttachmentView, user: EditUser, editor = true) =>
    attachmentJson(view, {
      editor,
      storage,
      seconds: signedSeconds(user, options.signedUrlTtlSeconds),
    });

  /** The layer, as for an edit, with attachments turned on. */
  async function layerOf(tx: Tx, user: EditUser, layerId: string, use: TargetUse) {
    const t = await options.edits.target(tx, user, layerId, use);
    const data = layerData(t.layer);
    if (!t.layer.attachmentsEnabled || !data) {
      throw new ApiError(409, "attachments_off", "Photos and files are turned off for this layer.");
    }
    return { t, data };
  }

  /** Refuses unless the feature is there and the person may edit it; `gone` when they read none. */
  async function assertEditable(tx: Tx, t: WriteTarget, key: string, gone: () => ApiError) {
    const { rows } = await tx.execute<{ may_edit: boolean }>(sql`
      select coalesce(${ruleSql(t.writeRule, t.layer)}, false) as may_edit from ${t.table} t
      where t.${sql.identifier(t.id.column)} = ${keyParam(t.id.kind, key)}
        and ${ruleSql(t.readRule, t.layer)}`);
    if (!rows[0]) throw gone();
    if (!rows[0].may_edit) throw notEditable();
  }

  async function feature(
    tx: Tx,
    user: EditUser,
    layerId: string,
    fid: string,
    token: string,
  ): Promise<Feature> {
    const { t, data } = await layerOf(tx, user, layerId, "write");
    // Before the feature is looked for: its id would find another one.
    if (token !== dataToken(data)) throw dataReplaced();
    const key = keyOf(t, fid);
    await assertEditable(tx, t, key, () => itemNotFound(fid));
    return { t, data, featureId: keyText(t.id.kind, key) };
  }

  /** One attachment of a feature that the person may edit, deleted ones included. */
  async function find(tx: Tx, user: EditUser, layerId: string, id: string, use: TargetUse) {
    const { t, data } = await layerOf(tx, user, layerId, use);
    const [view] = UUID.test(id)
      ? await findAttachments(tx, and(belongsSql(t.layer.id, data), eq(a.id, id)))
      : [];
    const key = view && parseKey(t.id.kind, view.row.featureId);
    if (!view || key === undefined) throw notFound(id);
    await assertEditable(tx, t, key, () => notFound(id));
    return { view, feature: { t, data, featureId: view.row.featureId } satisfies Feature };
  }

  const reload = async (tx: Tx | Db, id: string): Promise<AttachmentView> => {
    const [view] = await findAttachments(tx, eq(a.id, id));
    if (!view) throw notFound(id);
    return view;
  };

  const liveOf = ({ t, data, featureId }: Feature) =>
    and(liveSql(t.layer.id, data), eq(a.featureId, featureId));

  /** Under the layer's lock: whether there is room for one more, and where it goes. */
  async function nextPosition(tx: Tx, of: Feature): Promise<number> {
    const [now] = await tx
      .select({
        n: sql<number>`count(*)::integer`,
        next: sql<number>`coalesce(max(${a.position}) + 1, 0)`,
      })
      .from(a)
      .where(liveOf(of));
    if ((now?.n ?? 0) >= perFeature) {
      throw new ApiError(
        409,
        "too_many_attachments",
        `A feature can have at most ${perFeature} photos and files. Delete one first.`,
        { limit: perFeature },
      );
    }
    return now?.next ?? 0;
  }

  const isGivenUp = async (tx: Tx, id: string): Promise<boolean> =>
    (
      await tx
        .select({ id: a.id })
        .from(a)
        .where(and(eq(a.id, id), givenUpSql))
    ).length > 0;

  /** After their row is gone. One that can't be deleted now is an orphan, for the clean-up. */
  async function deleteFiles(keys: (string | null)[]): Promise<void> {
    for (const key of keys) {
      if (key === null) continue;
      await storage
        .delete(key)
        .catch((e) => log(`Could not delete ${key}; the clean-up will: ${reason(e)}`));
    }
  }

  return {
    settings: () => ({ maxBytes, perFeature, importMaxFiles: IMPORT_MAX_FILES }),

    async list(user, layerId, fid, token, { deleted } = {}) {
      const [layer] = UUID.test(layerId)
        ? await db.select().from(schema.layers).where(eq(schema.layers.id, layerId))
        : [];
      const rights = layer && (await layerRights(db, user, layer, log));
      if (!layer || !rights?.read.read) throw layerNotFound(layerId);
      const writes = rights.write.read && !structuralEditBlock(layer, options.dataSchema);
      if (deleted && !writes) {
        throw new ApiError(403, "write_required", "You do not have permission to edit this layer.");
      }
      const id = featureIdInfo(layer);
      const data = layerData(layer);
      if (!layer.attachmentsEnabled || !id || !data || token !== dataToken(data)) return [];
      const key = parseKey(id.kind, fid);
      if (key === undefined) throw itemNotFound(fid);
      if (!(await hasPlainTable(db, layer, options.dataSchema, { log }))) {
        throw layerNotFound(layerId);
      }
      const mayEdit = rights.write.read ? ruleSql(rights.write.rowFilter, layer) : sql`false`;
      const { rows } = await db.execute<{ may_edit: boolean }>(sql`
        select coalesce(${mayEdit}, false) as may_edit from ${source(layer).table} t
        where t.${sql.identifier(id.column)} = ${keyParam(id.kind, key)}
          and ${ruleSql(rights.read.rowFilter, layer)}`);
      if (!rows[0]) throw itemNotFound(fid);
      const editor = writes && rows[0].may_edit;
      if (deleted && !editor) throw notEditable();
      const shown = deleted ? "deleted" : editor ? "all" : "ready";
      const found = await findAttachments(
        db,
        shownSql(layer.id, data, keyText(id.kind, key), shown),
      );
      return Promise.all(found.map((view) => toJson(view, user, editor)));
    },

    async create(user, layerId, fid, input) {
      const file = checkFile(input, maxBytes);
      const view = await transact(db, async (tx) => {
        const of = await feature(tx, user, layerId, fid, input.data);
        const position = await nextPosition(tx, of);
        const id = randomUUID();
        const layer = of.t.layer.id;
        await tx.insert(a).values({
          id,
          layerId: layer,
          ...of.data,
          featureId: of.featureId,
          ...file,
          caption: input.caption,
          position,
          // Relative to the storage prefix (rule 5); the person's name for it is not in it.
          originalKey: `attachments/${layer}/${id}/original`,
          createdBy: user.id,
        });
        await giveAddress(tx, {
          key: `attachments/${layer}/${id}/original`,
          userId: user.id,
          size: file.size,
          seconds: UPLOAD_URL_SECONDS,
        });
        await assertRoom(tx, options, { userId: user.id, adding: file.size, reader: "self" });
        return reload(tx, id);
      });
      const seconds = signedSeconds(user, UPLOAD_URL_SECONDS);
      const url = await storage.presignPut(view.row.originalKey, {
        expiresIn: seconds,
        contentType: file.contentType,
        size: file.size,
      });
      return {
        attachment: await toJson(view, user),
        upload: {
          url,
          headers: { "Content-Type": file.contentType },
          expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
        },
      };
    },

    async complete(user, layerId, id) {
      const { view: seen } = await db.transaction((tx) => find(tx, user, layerId, id, "preview"));
      if (seen.row.deletedAt) throw notFound(id);
      if (seen.row.status !== "pending") {
        return { attachment: await toJson(seen, user), started: false };
      }
      const { originalKey, size } = seen.row;
      const head = await storage.head(originalKey);
      if (!head) {
        throw new ApiError(
          409,
          "upload_incomplete",
          "The file has not arrived yet. Send it again.",
        );
      }
      if (head.size !== size || head.size > maxBytes) {
        const gone = await db
          .delete(a)
          .where(and(eq(a.id, id), eq(a.status, "pending")))
          .returning({ key: a.originalKey });
        await deleteFiles(gone.map(({ key }) => key));
        throw head.size > maxBytes
          ? fileTooLarge(maxBytes)
          : new ApiError(
              409,
              "size_differs",
              "The file that arrived has another size than was said. Add it again.",
            );
      }
      const job = await transact(db, async (tx) => {
        const { view, feature: of } = await find(tx, user, layerId, id, "write");
        const { row } = view;
        if (row.deletedAt) throw notFound(id);
        if (row.status !== "pending") return undefined;
        // One that comes after its address ended no longer had its place.
        const position = (await isGivenUp(tx, row.id)) ? await nextPosition(tx, of) : row.position;
        await tx.update(a).set({ status: "processing", position }).where(eq(a.id, row.id));
        const job = await jobs.record(tx, {
          type: "attachment_process",
          payload: { attachment_id: row.id },
          layerId: row.layerId,
          createdBy: user.id,
        });
        // The limit may have been lowered since. The file is counted already.
        await assertRoom(tx, options, {
          userId: row.createdBy,
          adding: row.size,
          reader: row.createdBy === user.id ? "self" : "other",
          agreed: true,
        });
        return job;
      });
      // After commit (D-061). A failure frees the attachment.
      if (job) await jobs.enqueue(job);
      return { attachment: await toJson(await reload(db, id), user), started: job !== undefined };
    },

    async setCaption(user, layerId, id, caption) {
      const view = await transact(db, async (tx) => {
        const { view } = await find(tx, user, layerId, id, "write");
        // One without a usable file is about to go: a change would keep it for longer.
        const kept = view.row.status === "processing" || view.row.status === "ready";
        if (view.row.deletedAt || !kept) throw notFound(id);
        await tx.update(a).set({ caption }).where(eq(a.id, view.row.id));
        return reload(tx, view.row.id);
      });
      return toJson(view, user);
    },

    async setOrder(user, layerId, fid, token, ids) {
      const views = await transact(db, async (tx) => {
        const of = await feature(tx, user, layerId, fid, token);
        const live = await tx.select({ id: a.id }).from(a).where(liveOf(of));
        const wanted = new Set(ids.map((id) => id.toLowerCase()));
        const same = wanted.size === ids.length && wanted.size === live.length;
        if (!same || live.some(({ id }) => !wanted.has(id))) {
          throw new ApiError(
            409,
            "attachments_changed",
            "The feature's photos and files were changed while you were ordering them. Load them again.",
          );
        }
        const order = sql.param([...wanted]);
        await tx
          .update(a)
          .set({ position: sql`array_position(${order}::uuid[], ${a.id}) - 1` })
          .where(liveOf(of));
        return findAttachments(tx, shownSql(of.t.layer.id, of.data, of.featureId, "all"));
      });
      return Promise.all(views.map((view) => toJson(view, user)));
    },

    async remove(user, layerId, id, { forGood }) {
      const row = await transact(db, async (tx) => {
        const { view } = await find(tx, user, layerId, id, "write");
        const { row } = view;
        if (forGood) {
          // The keys as they are when the row goes: the worker may just have written its own.
          // A job that ends later finds no row, and deletes what it made.
          const [gone] = await tx.delete(a).where(eq(a.id, row.id)).returning();
          return gone ?? row;
        }
        if (row.deletedAt === null) {
          await tx
            .update(a)
            .set({ deletedAt: sql`now()`, deletedBy: user.id })
            .where(eq(a.id, row.id));
        }
        return row;
      });
      if (forGood) await deleteFiles([row.originalKey, row.largeKey, row.smallKey]);
      return { filename: row.filename };
    },

    async restore(user, layerId, id) {
      const view = await transact(db, async (tx) => {
        const { view, feature: of } = await find(tx, user, layerId, id, "write");
        if (view.row.deletedAt === null) return view;
        // Refused, or it never came: there is no file to bring back.
        if (view.row.status === "failed" || (await isGivenUp(tx, view.row.id))) throw notFound(id);
        await nextPosition(tx, of);
        await tx
          .update(a)
          .set({ deletedAt: null, deletedBy: null, deletedWithFeature: false })
          .where(eq(a.id, view.row.id));
        return reload(tx, view.row.id);
      });
      return toJson(view, user);
    },

    async original(user, layerId, id) {
      const { row } = await db.transaction(
        async (tx) => (await find(tx, user, layerId, id, "read")).view,
      );
      // Before that it may not be there; after a refusal the worker has deleted it.
      if (row.status !== "processing" && row.status !== "ready") throw notFound(id);
      return storage.presignGet(row.originalKey, {
        expiresIn: signedSeconds(user, options.signedUrlTtlSeconds),
        filename: row.filename,
      });
    },

    async summary(layerId) {
      const [layer] = UUID.test(layerId)
        ? await db.select().from(schema.layers).where(eq(schema.layers.id, layerId))
        : [];
      if (!layer) throw layerNotFound(layerId);
      const data = layerData(layer);
      if (!data) return { count: 0, bytes: 0 };
      const [sum] = await db
        .select({
          count: sql<number>`count(*)::integer`,
          bytes: sql<string>`coalesce(sum(${a.size} + ${a.versionsSize}), 0)`,
        })
        .from(a)
        .where(liveSql(layer.id, data));
      return { count: sum?.count ?? 0, bytes: Number(sum?.bytes ?? 0) };
    },
  };
}

/** The bytes attachments take in storage, for the dashboard: deleted ones too, until they go. */
export async function storedBytes(db: Db): Promise<number> {
  const [sum] = await db
    .select({ bytes: sql<string>`coalesce(sum(${a.size} + ${a.versionsSize}), 0)` })
    .from(a)
    .where(inArray(a.status, ["processing", "ready"]));
  return Number(sum?.bytes ?? 0);
}
