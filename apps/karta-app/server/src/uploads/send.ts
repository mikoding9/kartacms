/**
 * An upload that a person sends: starting it, signing its parts, and completing it with
 * the job that loads it (D-060, D-061). The zip of an import of photos (D-190) goes the
 * same way.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { failWaitingImport } from "../attachments/data.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice } from "../errors.js";
import { jobToJson } from "../jobs/service.js";
import { signedSeconds } from "../keys/use.js";
import { reason } from "../reason.js";
import type { UploadedPart } from "../storage/types.js";
import {
  assertUpload,
  assertUploadTeam,
  type UploadUser,
  uploadNotFound,
  uploadRights,
} from "./access.js";
import { extensionOf, planUpload, UPLOAD_URL_LIFETIME, uploadKind } from "./files.js";
import { assertRoom, giveAddress } from "./limit.js";
import {
  assertReplaces,
  checkManagesReplaced,
  checkReplace,
  checkSourceSrid,
  recordLoad,
} from "./loads.js";
import { check, load, lock, markUploaded, notPending, toJson, touch } from "./rows.js";
import {
  type CreatedUpload,
  type Tx,
  type UploadDeps,
  type UploadPlan,
  type UploadRow,
  type UploadService,
  UUID,
} from "./types.js";

/** The storage has another file than was announced, or none; the log says what. */
const NOT_WHOLE = "The file did not arrive whole. Upload it again.";

/** The methods of the upload service for files that people send. */
export function createUploadSending({
  db,
  storage,
  jobs,
  options,
  settings,
  log,
  storageTransaction,
}: UploadDeps): Pick<
  UploadService,
  "create" | "createZip" | "signParts" | "complete" | "completeZip"
> {
  /**
   * Deletes a file of another size than announced, best effort. Its upload goes on: the
   * right file can still be sent.
   */
  async function dropWrongFile(id: string): Promise<void> {
    try {
      await storageTransaction(async (tx) => {
        // Again under the lock: the right one may have come, and be in use.
        const upload = await lock(tx, id);
        if (upload.status !== "pending") return;
        const head = await storage.head(upload.storageKey);
        if (head && head.size !== upload.size) await storage.delete(upload.storageKey);
      });
    } catch (e) {
      log(`Could not delete the file of upload ${id}, which has another size: ${reason(e)}`);
    }
  }

  /**
   * Checks that a pending upload's file is in storage, joining its parts, and then
   * does `work` in a transaction, which marks the upload sent or resolves to
   * undefined when it no longer could.
   */
  async function arrive<T extends object>(
    upload: UploadRow,
    parts: UploadedPart[] | undefined,
    work: (tx: Tx) => Promise<T | undefined>,
  ): Promise<T> {
    await touch(db, upload.id);

    if (upload.multipartUploadId) {
      const count = partCountOf(upload);
      const byNumber = new Map((parts ?? []).map((p) => [p.partNumber, p.etag]));
      const missing: number[] = [];
      for (let n = 1; n <= count; n++) if (!byNumber.has(n)) missing.push(n);
      const extra = [...byNumber.keys()].filter((n) => n < 1 || n > count);
      if (missing.length || extra.length) {
        throw new ApiError(
          409,
          "upload_incomplete",
          missing.length
            ? `Parts missing: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ", …" : ""}.`
            : `Unknown part numbers: ${extra.join(", ")}; the upload has ${count} parts.`,
        );
      }
      try {
        await storage.completeMultipartUpload(
          upload.storageKey,
          upload.multipartUploadId,
          [...byNumber].map(([partNumber, etag]) => ({ partNumber, etag })),
        );
      } catch (e) {
        // Joined already: by another request at the same time, or by one that ended before
        // it could say so here. Nothing else puts a file under this key.
        const joined = await storage.head(upload.storageKey).catch(() => null);
        if (joined?.size !== upload.size) {
          log(`Completing multipart upload ${upload.id} failed: ${reason(e)}`);
          throw new ApiError(409, "upload_incomplete", NOT_WHOLE);
        }
      }
    }

    const head = await storage.head(upload.storageKey);
    if (!head || head.size !== upload.size) {
      const found = head ? `${head.size} bytes` : "no file";
      log(`Upload ${upload.id}: storage has ${found}; ${upload.size} bytes were announced.`);
      if (upload.multipartUploadId) {
        // The multipart upload is gone now; it cannot be resumed, so the upload fails.
        const gone = await storage.delete(upload.storageKey).then(
          () => true,
          (e: unknown) => {
            log(`Could not delete the file of upload ${upload.id}: ${reason(e)}`);
            return false;
          },
        );
        await db
          .update(schema.uploads)
          .set({
            status: "failed",
            multipartUploadId: null,
            // It counts as long as its file is there (D-196).
            ...(gone ? { countsFor: null } : {}),
            error: NOT_WHOLE,
          })
          .where(and(eq(schema.uploads.id, upload.id), eq(schema.uploads.status, "pending")));
        if (upload.forAttachments) await failWaitingImport(db, upload.id);
      } else if (head) await dropWrongFile(upload.id);
      throw new ApiError(409, "upload_incomplete", NOT_WHOLE);
    }

    const recorded = await transact(db, work).catch(async (e: unknown) => {
      // Refused (say, under the layer's lock): the stored file is whole and
      // the multipart upload is gone, so the upload stays pending as a
      // single object and can be completed again.
      if (upload.multipartUploadId) {
        await db
          .update(schema.uploads)
          .set({ multipartUploadId: null })
          .where(and(eq(schema.uploads.id, upload.id), eq(schema.uploads.status, "pending")))
          .catch(() => {});
      }
      throw e;
    });
    if (!recorded) {
      // Aborted or deleted meanwhile, perhaps before storage completed the
      // file. If another completion won instead, the file is in use.
      const [now] = await db.select().from(schema.uploads).where(eq(schema.uploads.id, upload.id));
      if (!now || now.status === "aborted") {
        await storage.delete(upload.storageKey).catch((e: unknown) => {
          log(`Could not delete the file of upload ${upload.id}, aborted meanwhile: ${reason(e)}`);
        });
      }
      throw now ? notPending(now) : uploadNotFound(upload.id);
    }
    return recorded;
  }

  /**
   * The limit again, at the end of the transaction that completes an upload: it may have
   * been lowered since the start. The upload is counted already.
   */
  const assertStillRoom = (tx: Tx, upload: UploadRow, user: UploadUser): Promise<void> =>
    assertRoom(tx, options, {
      userId: upload.countsFor,
      adding: upload.size,
      reader: upload.countsFor === user.id ? "self" : "other",
      agreed: true,
    });

  /** Records a planned upload and signs where to send it; see `createZip` for the steps. */
  async function begin<T = undefined>(
    plan: UploadPlan,
    user: UploadUser,
    owned: { teamId: string | null; forAttachments?: boolean },
    steps: {
      may: (tx: Tx) => Promise<void>;
      record?: (tx: Tx, uploadId: string) => Promise<T>;
    },
  ): Promise<{ recorded: T; upload: CreatedUpload }> {
    // Before storage is touched, and again with the row.
    await transact(db, steps.may);
    const id = randomUUID();
    // Relative to the storage prefix (rule 5); never built from the raw name.
    const storageKey = `uploads/${id}/${plan.storageName}`;
    const multipartUploadId =
      plan.method === "multipart"
        ? await storage.createMultipartUpload(storageKey, { contentType: plan.contentType })
        : null;
    let made: { row: UploadRow | undefined; recorded: T };
    try {
      made = await transact(db, async (tx) => {
        await steps.may(tx);
        const [row] = await tx
          .insert(schema.uploads)
          .values({
            id,
            storageKey,
            filename: plan.filename,
            size: plan.size,
            contentType: plan.contentType,
            status: "pending",
            multipartUploadId,
            partSize: plan.partSize ?? null,
            uploadedBy: user.id,
            countsFor: user.id,
            ...owned,
          })
          .returning();
        if (plan.method === "single") {
          await giveAddress(tx, {
            key: storageKey,
            userId: user.id,
            size: plan.size,
            seconds: UPLOAD_URL_LIFETIME,
          });
        }
        const recorded = (await steps.record?.(tx, id)) as T;
        await assertRoom(tx, options, { userId: user.id, adding: plan.size, reader: "self" });
        return { row, recorded };
      });
    } catch (e) {
      if (multipartUploadId) {
        await storage.abortMultipartUpload(storageKey, multipartUploadId).catch(() => {});
      }
      throw e;
    }
    const { row, recorded } = made;
    if (!row) throw new Error("Inserting the upload returned no row.");
    const upload = await toJson(db, row);
    if (plan.method === "multipart" && plan.partSize && plan.partCount) {
      const { partSize, partCount } = plan;
      return { recorded, upload: { upload, method: "multipart", partSize, partCount } };
    }
    const url = await storage.presignPut(storageKey, {
      expiresIn: signedSeconds(user, UPLOAD_URL_LIFETIME),
      contentType: plan.contentType,
      size: plan.size,
    });
    const headers = { "Content-Type": plan.contentType };
    return { recorded, upload: { upload, method: "single", url, headers } };
  }

  function partCountOf(upload: UploadRow): number {
    return upload.partSize ? Math.ceil(upload.size / upload.partSize) : 0;
  }

  /** Every part has the same size but the last, which has the rest. */
  const partSizeOf = ({ size, partSize }: UploadRow, partNumber: number): number =>
    partSize ? Math.min(partSize, size - (partNumber - 1) * partSize) : size;

  return {
    async create(input, user) {
      const teamId = input.teamId ?? null;
      const may = async (tx: Tx) => {
        await assertUploadTeam(tx, await uploadRights(tx, user), teamId);
        // Before the file is sent for nothing; checked again when it is complete.
        await jobs.refuseMoreLoads(tx, user.id);
      };
      const { replace } = input;
      if (replace) {
        // What `complete` asks before it touches storage, in its order. A .zip
        // says what it holds only there.
        const zip = extensionOf(input.filename) === ".zip";
        const kind = zip ? undefined : uploadKind(input.filename);
        if (kind === "raster" && replace.dropAttachments) {
          throw new ApiError(400, "invalid_body", "`dropAttachments` is for vector data only.");
        }
        if (!UUID.test(replace.layerId)) throw notAChoice("layer", replace.layerId);
        if (!user.isAdmin) await checkManagesReplaced(db, replace.layerId, user.id);
        await checkReplace(db, replace.layerId, kind, {
          dropAttachments: replace.dropAttachments,
        });
      }
      const { upload } = await begin(planUpload(input, settings), user, { teamId }, { may });
      return upload;
    },

    async createZip(input, user, steps) {
      const plan = planUpload(input, { ...settings, extensions: [".zip"] });
      return begin(plan, user, { teamId: null, forAttachments: true }, steps);
    },

    async signParts(id, partNumbers, user) {
      await transact(db, (tx) => check(tx, id, user, "send"));
      const upload = await load(db, id);
      if (upload.status !== "pending") throw notPending(upload);
      if (!upload.multipartUploadId) {
        throw new ApiError(
          409,
          "upload_not_multipart",
          "This upload is a single PUT; it has no parts to sign.",
        );
      }
      const count = partCountOf(upload);
      const bad = partNumbers.filter((n) => n < 1 || n > count);
      if (bad.length) {
        throw new ApiError(
          400,
          "invalid_part_number",
          `Part numbers must be between 1 and ${count}; got ${bad.join(", ")}.`,
        );
      }
      const multipartId = upload.multipartUploadId;
      await touch(db, id);
      return Promise.all(
        [...new Set(partNumbers)].map(async (partNumber) => ({
          partNumber,
          url: await storage.presignUploadPart(upload.storageKey, multipartId, partNumber, {
            expiresIn: signedSeconds(user, UPLOAD_URL_LIFETIME),
            size: partSizeOf(upload, partNumber),
          }),
        })),
      );
    },

    async complete(givenId, parts, user, askedKind, replace, sourceSrid) {
      await transact(db, (tx) => check(tx, givenId, user, "send"));
      const upload = await load(db, givenId);
      // The row's own id, never the URL's: the job's payload is compared as text.
      const id = upload.id;
      if (upload.forAttachments) {
        throw new ApiError(
          409,
          "upload_for_photos",
          "This zip is for adding photos to a layer. It can't be loaded as data.",
        );
      }
      if (upload.status !== "pending") throw notPending(upload);
      // Checked before storage is touched: a wrong kind, target or SRID changes nothing.
      const kind = uploadKind(upload.filename, askedKind);
      if (sourceSrid !== undefined) {
        if (extensionOf(upload.filename) !== ".csv") {
          throw new ApiError(
            400,
            "invalid_body",
            "A coordinate system can be chosen only for a CSV file.",
          );
        }
        await checkSourceSrid(db, sourceSrid);
      }
      if (replace) {
        if (
          kind === "raster" &&
          (replace.sourceTable !== undefined ||
            replace.allowDroppedColumns ||
            replace.dropAttachments)
        ) {
          throw new ApiError(
            400,
            "invalid_body",
            "`sourceTable`, `allowDroppedColumns` and `dropAttachments` are for vector data only.",
          );
        }
        if (!UUID.test(replace.layerId)) {
          throw notAChoice("layer", replace.layerId);
        }
        const { layerId, dropAttachments } = replace;
        // First whether they manage it: anything else would tell about a layer they can't see.
        if (!user.isAdmin) await checkManagesReplaced(db, layerId, user.id);
        await checkReplace(db, layerId, kind, { dropAttachments });
      }
      // Marks it uploaded and records the ingest in one transaction; enqueue after commit (D-061).
      const recorded = await arrive(upload, parts, async (tx) => {
        // Checked again under the layer's lock: the person still manages it
        // (D-169), and one replace per layer at a time (D-116).
        let isAdmin = false;
        if (replace) {
          isAdmin = (await assertReplaces(tx, user, replace.layerId)).isAdmin;
          await checkReplace(tx, replace.layerId, kind, {
            lock: true,
            dropAttachments: replace.dropAttachments,
          });
        }
        // Held before the upload's row is locked.
        const rights = await uploadRights(tx, user);
        const done = await markUploaded(tx, id);
        if (!done) return undefined;
        // Still in the team that gets the new layers.
        assertUpload(rights, done, "send");
        const job = await recordLoad(tx, jobs, done, {
          kind,
          replace,
          // Only an admin removes a row rule (D-169), and not with a key (D-172).
          keepRowRules: !isAdmin || Boolean(user.key),
          sourceSrid,
          createdBy: user.id,
        });
        await assertStillRoom(tx, done, user);
        return { done, job };
      });
      const job = await jobs.enqueue(recorded.job);
      return { upload: await toJson(db, await load(db, id)), job: jobToJson(job, user) };
    },

    async completeZip(id, parts, user, work) {
      const upload = await load(db, id);
      if (upload.status !== "pending") throw notPending(upload);
      return arrive(upload, parts, async (tx) => {
        const done = await work(tx);
        // Thrown, so that nothing of the work stays.
        const sent = await markUploaded(tx, upload.id);
        if (!sent) throw notPending(await load(db, upload.id));
        await assertStillRoom(tx, sent, user);
        return done;
      });
    },
  };
}
