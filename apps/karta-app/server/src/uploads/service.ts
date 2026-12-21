import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { JobJson, JobService } from "../jobs/service.js";
import { jobToJson } from "../jobs/service.js";
import type { Storage } from "../storage/types.js";

export type UploadRow = typeof schema.uploads.$inferSelect;
/** A reference to a layer (D-111): the rest is at `GET /api/layers/:id`. */
export interface LayerRef {
  id: string;
  slug: string;
  title: string;
}

/** Formats vector ingest accepts (D-059). The worker checks the real format. */
export const VECTOR_EXTENSIONS = [".gpkg", ".geojson", ".json", ".fgb", ".zip"] as const;
/**
 * Rasters (D-106): GeoTIFF (COG and BigTIFF included), JPEG 2000, ERDAS
 * Imagine and ASCII Grid. A zip is vector unless completed as a raster. The
 * worker checks the real driver.
 */
export const RASTER_EXTENSIONS = [".tif", ".tiff", ".jp2", ".img", ".asc"] as const;
/** Every extension an upload may have. */
export const UPLOAD_EXTENSIONS = [...VECTOR_EXTENSIONS, ...RASTER_EXTENSIONS] as const;

/** What an upload is processed as: vector ingest, or a raster build (D-106). */
export type UploadKind = "vector" | "raster";

/**
 * The kind of an upload, from its extension and the kind the panel asked
 * for. A raster extension is always raster; a zip is raster only when asked;
 * anything else is vector. A kind that does not fit the file is refused.
 */
export function uploadKind(filename: string, asked?: UploadKind | undefined): UploadKind {
  const ext = extensionOf(filename);
  const raster = (RASTER_EXTENSIONS as readonly string[]).includes(ext);
  if (raster) {
    if (asked === "vector") {
      throw new ApiError(400, "invalid_kind", `A ${ext} file is a raster, not vector data.`);
    }
    return "raster";
  }
  if (ext === ".zip") return asked ?? "vector";
  if (asked === "raster") {
    throw new ApiError(
      400,
      "invalid_kind",
      `A ${ext || "file without an extension"} is not a raster.`,
    );
  }
  return "vector";
}
/** Files above this use a multipart upload (D-060). */
export const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
/** Default part size (D-060); larger only when a file would need more than MAX_PARTS. */
export const PART_SIZE = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
/** Lifetime of every pre-signed upload URL, in seconds. */
export const UPLOAD_URL_LIFETIME = 3600;
/** Part URLs signed per call. */
export const MAX_PARTS_PER_CALL = 100;

export interface UploadSettings {
  maxBytes: number;
  multipartThreshold: number;
  partSize: number;
  /** Every accepted extension: the vector ones, then the raster ones. */
  extensions: string[];
  /** Vector data (D-059); `.zip` is here, and is a raster only when completed as one. */
  vectorExtensions: string[];
  /** Rasters (D-106). */
  rasterExtensions: string[];
}

/** The upload as the API returns it: no storage key, no multipart id. */
export interface UploadJson {
  id: string;
  filename: string;
  size: number;
  contentType: string;
  status: UploadRow["status"];
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
  uploadedBy: string | null;
}

export function uploadToJson(u: UploadRow): UploadJson {
  return {
    id: u.id,
    filename: u.filename,
    size: u.size,
    contentType: u.contentType,
    status: u.status,
    error: u.error,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    uploadedBy: u.uploadedBy,
  };
}

/** The extension, lower case with its dot, or "" (".gpkg" counts as an extension). */
export function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/**
 * A storage-safe file name: keeps [A-Za-z0-9._-], collapses everything else
 * to "_", never starts with a dot, at most 100 characters, extension kept.
 * The original name is stored as given and never used as a path.
 */
export function cleanFilename(filename: string): string {
  const clean = (s: string) =>
    s
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9._-]+/g, "_");
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const rawStem = dot >= 0 ? base.slice(0, dot) : base;
  const rawExt = dot >= 0 ? base.slice(dot + 1) : "";
  const extBody = clean(rawExt)
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 20);
  const ext = extBody ? `.${extBody}` : "";
  const stem = clean(rawStem).replace(/^\.+/, "") || "upload";
  return `${stem.slice(0, 100 - ext.length)}${ext}`;
}

/** Part size for a file: the default, or larger so the file needs at most 10,000 parts. */
export function partSizeFor(size: number, partSize: number): number {
  const min = Math.ceil(size / MAX_PARTS);
  if (min <= partSize) return partSize;
  const mib = 1024 * 1024;
  return Math.ceil(min / mib) * mib;
}

export interface NewUpload {
  filename: string;
  size: number;
  contentType: string;
}

export interface UploadPlan {
  filename: string;
  size: number;
  contentType: string;
  storageName: string;
  method: "single" | "multipart";
  partSize: number | undefined;
  partCount: number | undefined;
}

/** Checks a new upload against the limits and decides how the browser sends it. */
export function planUpload(input: NewUpload, settings: UploadSettings): UploadPlan {
  if (input.size === 0) throw new ApiError(400, "empty_file", "The file is empty.");
  if (input.size > settings.maxBytes) {
    throw new ApiError(
      413,
      "file_too_large",
      `The file is ${input.size} bytes; the limit is ${settings.maxBytes} bytes.`,
    );
  }
  const ext = extensionOf(input.filename);
  if (!settings.extensions.includes(ext)) {
    throw new ApiError(
      415,
      "unsupported_format",
      `Files ending in ${ext || "(no extension)"} cannot be uploaded. ` +
        `Accepted: ${settings.extensions.join(", ")}.`,
    );
  }
  const contentType = input.contentType.trim() || "application/octet-stream";
  const multipart = input.size > settings.multipartThreshold;
  const partSize = multipart ? partSizeFor(input.size, settings.partSize) : undefined;
  return {
    filename: input.filename,
    size: input.size,
    contentType,
    storageName: cleanFilename(input.filename),
    method: multipart ? "multipart" : "single",
    partSize,
    partCount: partSize ? Math.ceil(input.size / partSize) : undefined,
  };
}

export type CreatedUpload =
  | {
      upload: UploadJson;
      method: "single";
      url: string;
      headers: { "Content-Type": string };
    }
  | { upload: UploadJson; method: "multipart"; partSize: number; partCount: number };

export interface UploadService {
  settings(): UploadSettings;
  create(input: NewUpload, userId: string | null): Promise<CreatedUpload>;
  signParts(id: string, partNumbers: number[]): Promise<{ partNumber: number; url: string }[]>;
  /**
   * Completes the upload and records its job: `vector_ingest`, or
   * `raster_build` for a raster (by extension, or a zip with kind raster).
   */
  complete(
    id: string,
    parts: { partNumber: number; etag: string }[] | undefined,
    userId: string | null,
    kind?: UploadKind | undefined,
  ): Promise<{ upload: UploadJson; job: JobJson }>;
  abort(id: string): Promise<UploadJson>;
  list(): Promise<UploadJson[]>;
  get(id: string): Promise<{ upload: UploadJson; jobs: JobJson[]; layers: LayerRef[] }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notPending(upload: UploadRow): ApiError {
  return new ApiError(
    409,
    "upload_not_pending",
    `The upload is ${upload.status}; only a pending upload can be changed.`,
  );
}

export function createUploadService(
  db: Db,
  storage: Storage,
  jobs: JobService,
  options: { maxBytes: number; log?: (message: string) => void },
): UploadService {
  const settings: UploadSettings = {
    maxBytes: options.maxBytes,
    multipartThreshold: MULTIPART_THRESHOLD,
    partSize: PART_SIZE,
    extensions: [...UPLOAD_EXTENSIONS],
    vectorExtensions: [...VECTOR_EXTENSIONS],
    rasterExtensions: [...RASTER_EXTENSIONS],
  };
  const log = options.log ?? (() => {});

  async function load(id: string): Promise<UploadRow> {
    const [upload] = UUID.test(id)
      ? await db.select().from(schema.uploads).where(eq(schema.uploads.id, id))
      : [];
    if (!upload) throw new ApiError(404, "upload_not_found", `No upload with id ${id}.`);
    return upload;
  }

  function partCountOf(upload: UploadRow): number {
    return upload.partSize ? Math.ceil(upload.size / upload.partSize) : 0;
  }

  return {
    settings: () => ({
      ...settings,
      extensions: [...settings.extensions],
      vectorExtensions: [...settings.vectorExtensions],
      rasterExtensions: [...settings.rasterExtensions],
    }),

    async create(input, userId) {
      const plan = planUpload(input, settings);
      const id = randomUUID();
      // Relative to the storage prefix (rule 5); never built from the raw name.
      const storageKey = `uploads/${id}/${plan.storageName}`;
      const multipartUploadId =
        plan.method === "multipart"
          ? await storage.createMultipartUpload(storageKey, { contentType: plan.contentType })
          : null;
      let row: UploadRow | undefined;
      try {
        [row] = await db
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
            uploadedBy: userId,
          })
          .returning();
      } catch (e) {
        if (multipartUploadId) {
          await storage.abortMultipartUpload(storageKey, multipartUploadId).catch(() => {});
        }
        throw e;
      }
      if (!row) throw new Error("Inserting the upload returned no row.");
      const upload = uploadToJson(row);
      if (plan.method === "multipart" && plan.partSize && plan.partCount) {
        return { upload, method: "multipart", partSize: plan.partSize, partCount: plan.partCount };
      }
      const url = await storage.presignPut(storageKey, {
        expiresIn: UPLOAD_URL_LIFETIME,
        contentType: plan.contentType,
      });
      return { upload, method: "single", url, headers: { "Content-Type": plan.contentType } };
    },

    async signParts(id, partNumbers) {
      const upload = await load(id);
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
      return Promise.all(
        [...new Set(partNumbers)].map(async (partNumber) => ({
          partNumber,
          url: await storage.presignUploadPart(upload.storageKey, multipartId, partNumber, {
            expiresIn: UPLOAD_URL_LIFETIME,
          }),
        })),
      );
    },

    async complete(id, parts, userId, askedKind) {
      const upload = await load(id);
      if (upload.status !== "pending") throw notPending(upload);
      // Checked before storage is touched: a wrong kind changes nothing.
      const kind = uploadKind(upload.filename, askedKind);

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
          log(`Completing multipart upload ${upload.id} failed: ${String(e)}`);
          throw new ApiError(
            409,
            "upload_incomplete",
            "Storage refused to complete the upload: a part is missing, too small or has a different ETag.",
          );
        }
      }

      const head = await storage.head(upload.storageKey);
      if (!head || head.size !== upload.size) {
        const found = head ? `${head.size} bytes` : "no file";
        if (upload.multipartUploadId) {
          // The multipart upload is gone now; it cannot be resumed, so the upload fails.
          await storage.delete(upload.storageKey).catch(() => {});
          await db
            .update(schema.uploads)
            .set({
              status: "failed",
              multipartUploadId: null,
              error: `The stored file has ${found}; ${upload.size} bytes were declared.`,
            })
            .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")));
        }
        throw new ApiError(
          409,
          "upload_incomplete",
          `Storage has ${found} for this upload; ${upload.size} bytes were declared.`,
        );
      }

      // Mark it uploaded and record the ingest in one transaction; enqueue after commit (D-061).
      const recorded = await db.transaction(async (tx) => {
        const [done] = await tx
          .update(schema.uploads)
          .set({ status: "uploaded", multipartUploadId: null, error: null })
          .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")))
          .returning();
        if (!done) return undefined;
        // A raster is inspected and processed by one job; the worker creates
        // the layer, published, when it completes (D-103, D-105).
        const job =
          kind === "raster"
            ? await jobs.record(tx, {
                type: "raster_build",
                payload: { upload_id: id },
                uploadId: id,
                createdBy: userId,
              })
            : await jobs.record(tx, {
                type: "vector_ingest",
                payload: { upload_id: id },
                uploadId: id,
                createdBy: userId,
              });
        return { done, job };
      });
      if (!recorded) throw notPending(await load(id));
      const job = await jobs.enqueue(recorded.job);
      return { upload: uploadToJson(await load(id)), job: jobToJson(job) };
    },

    async abort(id) {
      const upload = await load(id);
      if (upload.status !== "pending") throw notPending(upload);
      if (upload.multipartUploadId) {
        await storage.abortMultipartUpload(upload.storageKey, upload.multipartUploadId);
      } else {
        await storage.delete(upload.storageKey);
      }
      const [aborted] = await db
        .update(schema.uploads)
        .set({ status: "aborted", multipartUploadId: null })
        .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")))
        .returning();
      if (!aborted) throw notPending(await load(id));
      return uploadToJson(aborted);
    },

    async list() {
      const rows = await db
        .select()
        .from(schema.uploads)
        .orderBy(desc(schema.uploads.createdAt), desc(schema.uploads.id))
        .limit(200);
      return rows.map(uploadToJson);
    },

    async get(id) {
      const upload = await load(id);
      const [jobRows, layers] = await Promise.all([
        db
          .select()
          .from(schema.jobs)
          .where(eq(schema.jobs.uploadId, id))
          .orderBy(desc(schema.jobs.createdAt)),
        db
          .select({ id: schema.layers.id, slug: schema.layers.slug, title: schema.layers.title })
          .from(schema.layers)
          .where(eq(schema.layers.uploadId, id))
          .orderBy(schema.layers.createdAt),
      ]);
      return { upload: uploadToJson(upload), jobs: jobRows.map(jobToJson), layers };
    },
  };
}
