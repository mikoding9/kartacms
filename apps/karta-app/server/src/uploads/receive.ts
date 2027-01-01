/**
 * Files that the server stores itself: those a schedule fetches (D-176) and the sample
 * data (D-219).
 */
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobRow } from "../jobs/service.js";
import { chunked } from "../storage/storage.js";
import type { UploadedPart } from "../storage/types.js";
import { discard } from "./abort.js";
import { assertUploadTeam, uploadRights } from "./access.js";
import { cleanFilename, partSizeFor } from "./files.js";
import { assertRoom, type Rooms, refusalOf, roomsOf } from "./limit.js";
import { checkReplace, recordLoad } from "./loads.js";
import { load, markUploaded, notPending } from "./rows.js";
import type { Tx, UploadDeps, UploadService } from "./types.js";

export const sampleExists = () =>
  new ApiError(
    409,
    "sample_exists",
    "You have the sample data already. Remove it first to load it again.",
  );

/** The body, until it is more than what the person or the installation may still store (D-196, D-263). */
async function* whileItFits(
  body: AsyncIterable<Uint8Array>,
  rooms: Rooms | undefined,
): AsyncGenerator<Uint8Array> {
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    const refused = rooms && refusalOf(rooms, size, "schedule");
    if (refused) throw refused;
    yield chunk;
  }
}

/** The methods of the upload service for files that the server stores. */
export function createUploadReceiving(
  deps: UploadDeps,
): Pick<UploadService, "receive" | "recordReplace" | "storeSample"> {
  const { db, storage, jobs, options, settings } = deps;

  return {
    async receive(file) {
      const id = randomUUID();
      const storageKey = `uploads/${id}/${cleanFilename(file.filename)}`;
      const { contentType, countsFor } = file;
      const rooms = await roomsOf(db, options, countsFor);
      const hash = createHash("sha256");
      const partSize = partSizeFor(settings.maxBytes, settings.partSize);
      const insert = (tx: DbOrTx, values: { size: number; multipartUploadId?: string }) =>
        tx.insert(schema.uploads).values({
          id,
          storageKey,
          filename: file.filename,
          contentType,
          status: "pending",
          partSize: values.multipartUploadId ? partSize : null,
          uploadedBy: null,
          countsFor,
          teamId: file.teamId,
          scheduleLayerId: file.scheduleLayerId,
          ...values,
        });
      let multipartId: string | undefined;
      let recorded = false;
      let size = 0;
      try {
        const parts: UploadedPart[] = [];
        const send = async (part: Uint8Array) => {
          if (multipartId === undefined) {
            multipartId = await storage.createMultipartUpload(storageKey, { contentType });
            // Before the parts: if this process dies, the abandoned-upload pass finds them (D-155).
            await insert(db, { size: 0, multipartUploadId: multipartId });
            recorded = true;
          }
          parts.push(await storage.uploadPart(storageKey, multipartId, parts.length + 1, part));
        };
        // One part is held back: a file that fits in one is sent whole.
        let held: Uint8Array | undefined;
        for await (const part of chunked(whileItFits(file.body, rooms), partSize)) {
          if (held) await send(held);
          hash.update(part);
          size += part.byteLength;
          held = part;
        }
        if (!held) throw new ApiError(400, "empty_file", "The file is empty.");
        const sha256 = hash.digest("hex");
        if (sha256 === file.knownSha256) {
          if (multipartId !== undefined) {
            await storage.abortMultipartUpload(storageKey, multipartId);
            await db.delete(schema.uploads).where(eq(schema.uploads.id, id));
          }
          return null;
        }
        // The size before the file is whole, so that nobody else takes the room meanwhile.
        const known = multipartId !== undefined;
        await transact(db, async (tx) => {
          if (known) {
            await tx
              .update(schema.uploads)
              .set({ size })
              .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")));
          } else await insert(tx, { size });
          await assertRoom(tx, options, { userId: countsFor, adding: size, reader: "schedule" });
        });
        recorded = true;
        if (multipartId === undefined) {
          await storage.put(storageKey, held, { contentType });
        } else {
          await send(held);
          await storage.completeMultipartUpload(storageKey, multipartId, parts);
        }
        const head = await storage.head(storageKey);
        if (head?.size !== size) {
          throw new Error(`Storage has ${head?.size ?? "no"} bytes of a file of ${size}.`);
        }
        await db
          .update(schema.uploads)
          .set({ multipartUploadId: null, partSize: null })
          .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")));
        return { id, sha256 };
      } catch (e) {
        if (recorded) await discard(deps, id);
        else if (multipartId !== undefined) {
          await storage.abortMultipartUpload(storageKey, multipartId).catch(() => {});
        }
        throw e;
      }
    },

    async recordReplace(tx, id, { layerId, kind, sourceTable, sourceSrid }) {
      await checkReplace(tx, layerId, kind, { lock: true });
      const done = await markUploaded(tx, id);
      if (!done) throw notPending(await load(db, id));
      return recordLoad(tx, jobs, done, {
        kind,
        replace: { layerId, sourceTable },
        keepRowRules: true,
        refuseEmpty: true,
        sourceSrid,
        createdBy: null,
      });
    },

    async storeSample({ filename, contentType, body, teamId }, user) {
      const id = randomUUID();
      const storageKey = `uploads/${id}/${cleanFilename(filename)}`;
      const size = body.byteLength;
      const may = async (tx: Tx) => assertUploadTeam(tx, await uploadRights(tx, user), teamId);
      try {
        await transact(db, async (tx) => {
          await may(tx);
          await tx.insert(schema.uploads).values({
            id,
            storageKey,
            filename,
            size,
            contentType,
            status: "pending",
            uploadedBy: user.id,
            countsFor: user.id,
            teamId,
            sample: "loading",
          });
          await assertRoom(tx, options, { userId: user.id, adding: size, reader: "self" });
        });
      } catch (e) {
        if (pgError(e)?.constraint === "uploads_sample_key") throw sampleExists();
        throw e;
      }
      let job: JobRow;
      try {
        await storage.put(storageKey, body, { contentType });
        const head = await storage.head(storageKey);
        if (head?.size !== size) {
          throw new Error(`Storage has ${head?.size ?? "no"} bytes of a file of ${size}.`);
        }
        job = await transact(db, async (tx) => {
          await may(tx);
          const done = await markUploaded(tx, id);
          if (!done) throw notPending(await load(db, id));
          return recordLoad(tx, jobs, done, {
            kind: "vector",
            replace: undefined,
            keepRowRules: false,
            sourceSrid: undefined,
            createdBy: user.id,
          });
        });
      } catch (e) {
        await discard(deps, id);
        throw e;
      }
      // After commit (D-061). A failure is recorded on the job.
      await jobs.enqueue(job);
    },
  };
}
