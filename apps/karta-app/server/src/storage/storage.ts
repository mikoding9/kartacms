/**
 * Object storage for karta-app, built on s3mini (D-056). This is the only
 * module that imports s3mini; everything else goes through the Storage
 * interface.
 */
import { S3mini, S3ServiceError, sanitizeETag } from "s3mini";
import type {
  ByteRange,
  CheckedStorage,
  GetResult,
  HeadResult,
  MultipartOptions,
  PutBody,
  StorageOptions,
  StorageSettings,
} from "./types.js";

export type * from "./types.js";

/** S3's minimum size for every part of a multipart upload but the last. */
export const MIN_PART_SIZE = 5 * 1024 * 1024;
/** S3's maximum number of parts in one multipart upload. */
const MAX_PARTS = 10_000;

/**
 * Checks a caller's key: relative, no empty, "." or ".." segments and no
 * control characters. Throws on a bad key; returns it unchanged otherwise.
 */
export function validateKey(key: string): string {
  if (typeof key !== "string" || key.length === 0) throw new TypeError("Storage key is empty");
  if (key.startsWith("/"))
    throw new TypeError(`Storage key must be relative: ${JSON.stringify(key)}`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new TypeError(`Storage key contains control characters: ${JSON.stringify(key)}`);
  }
  for (const segment of key.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new TypeError(`Storage key has an empty, "." or ".." segment: ${JSON.stringify(key)}`);
    }
  }
  return key;
}

/**
 * `attachment` with the file name twice (RFC 6266): an ASCII fallback, then
 * the exact name in UTF-8 (RFC 8187). Quotes, backslashes, path separators
 * and control characters never reach the header.
 */
export function contentDisposition(filename: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
  const name = filename.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim() || "download";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** For a signature. Browsers and curl set the header by themselves, from the body. */
function contentLength(size: number): string {
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError(`Invalid size ${size}`);
  return String(size);
}

/**
 * Storage refused the app's key (D-221). The message says what was refused and which
 * setting to look at, never the key: S3's own answer to an unknown key repeats it, so
 * that answer is left out here and not kept as the cause.
 */
export class StorageRefusedError extends Error {
  constructor(what: string, code: string) {
    super(
      /InvalidAccessKeyId|SignatureDoesNotMatch|Unauthorized/.test(code)
        ? `Storage refused to ${what}: it doesn't know karta-app's key, or the secret is wrong (${code}). Check KARTA_STORAGE_ACCESS_KEY and KARTA_STORAGE_SECRET_KEY.`
        : `Storage refused to ${what}: karta-app's key (KARTA_STORAGE_ACCESS_KEY) has no right to. The rights it needs are in docs/operations.md, "Storage keys".`,
    );
    this.name = "StorageRefusedError";
  }
}

/** The answer of S3 in an error, which s3mini sometimes wraps in another. */
function serviceError(error: unknown): S3ServiceError | undefined {
  if (error instanceof S3ServiceError) return error;
  return error instanceof Error && error.cause instanceof S3ServiceError ? error.cause : undefined;
}

/** Runs one request to storage; a refusal becomes a StorageRefusedError. */
async function asked<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const answer = serviceError(error);
    if (answer && (answer.status === 403 || answer.status === 401)) {
      throw new StorageRefusedError(what, String(answer.serviceCode ?? ""));
    }
    throw error;
  }
}

/** Path-style endpoint for s3mini: the bucket is the first path segment. */
function bucketUrl(base: string, bucket: string): string {
  return `${base.replace(/\/+$/, "")}/${encodeURIComponent(bucket)}`;
}

/**
 * Every request asks for the stored bytes as they are (D-154). Node's fetch sends
 * `Accept-Encoding: gzip, deflate, br` by default, and R2 then answers a HEAD or GET
 * of a compressible type (JSON, GeoJSON) gzipped, without Content-Length and with a
 * weak ETag: the upload size check read 0 bytes.
 */
function identityEncoding(fetchImpl: typeof fetch): typeof fetch {
  return (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
    return fetchImpl(input, { ...init, headers });
  };
}

export function createStorage(
  settings: StorageSettings,
  publicStorageUrl: string,
  options: StorageOptions = {},
): CheckedStorage {
  const prefix = settings.prefix;
  if (prefix !== "" && (!prefix.endsWith("/") || prefix.startsWith("/"))) {
    throw new TypeError('Storage prefix must be empty or end with "/" and not start with "/"');
  }
  if (prefix !== "") validateKey(prefix.slice(0, -1));

  const credentials = {
    accessKeyId: settings.accessKey,
    secretAccessKey: settings.secretKey,
    region: settings.region,
  };
  // Requests the app makes go to the internal endpoint.
  const client = new S3mini({
    ...credentials,
    endpoint: bucketUrl(settings.endpoint, settings.bucket),
    fetch: identityEncoding(options.fetch ?? ((input, init) => globalThis.fetch(input, init))),
    ...(options.requestTimeoutMs ? { requestAbortTimeout: options.requestTimeoutMs } : {}),
  });
  // Pre-signed URLs are for browsers and other clients. The host is part of
  // the signature, so they are signed against the public storage URL. This
  // client only signs; it never sends a request.
  const signer = new S3mini({
    ...credentials,
    endpoint: bucketUrl(publicStorageUrl, settings.bucket),
    fetch: () => Promise.reject(new Error("the signing client never sends requests")),
  });

  const fullKey = (key: string) => prefix + validateKey(key);

  /**
   * True when the key names no object. S3 answers 403 and not 404 for a missing object
   * to a key that may not list the whole bucket, so a refusal is checked with the list
   * of exactly this name, which the app's key may ask for (D-221).
   */
  async function isMissing(k: string): Promise<boolean> {
    const found = await client.listObjects("/", k, 1).catch(() => undefined);
    // The name itself sorts before every longer one.
    return found !== undefined && !found?.some((o) => o.Key === k);
  }

  async function uploadParts(
    key: string,
    source: Uint8Array | Blob | AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    { partSize, contentType }: MultipartOptions,
  ) {
    if (!Number.isInteger(partSize) || partSize < MIN_PART_SIZE) {
      throw new RangeError(`partSize must be an integer of at least ${MIN_PART_SIZE} bytes`);
    }
    const uploadId = await client.getMultipartUploadId(
      key,
      contentType ?? "application/octet-stream",
    );
    const parts: { partNumber: number; etag: string }[] = [];
    let size = 0;
    try {
      for await (const chunk of chunked(source, partSize)) {
        if (parts.length >= MAX_PARTS) throw new RangeError(`More than ${MAX_PARTS} parts`);
        parts.push(await client.uploadPart(key, uploadId, chunk, parts.length + 1));
        size += chunk.byteLength;
      }
      // An empty source still needs one (empty) part to complete.
      if (parts.length === 0)
        parts.push(await client.uploadPart(key, uploadId, new Uint8Array(0), 1));
      const result = await client.completeMultipartUpload(key, uploadId, parts);
      return { etag: sanitizeETag(result.etag ?? ""), size, parts: parts.length };
    } catch (error) {
      await client.abortMultipartUpload(key, uploadId).catch(() => undefined);
      throw error;
    }
  }

  return {
    async put(key, body: PutBody, opts = {}) {
      const k = fullKey(key);
      const res = await asked(`write ${k}`, () =>
        client.putObject(k, body, opts.contentType ?? "application/octet-stream"),
      );
      return { etag: sanitizeETag(res.headers.get("etag") ?? "") };
    },

    async get(key, opts: { range?: ByteRange } = {}) {
      const k = fullKey(key);
      const range = opts.range;
      if (range) {
        if (!Number.isInteger(range.start) || !Number.isInteger(range.end)) {
          throw new RangeError("Range bounds must be integers");
        }
        if (range.start < 0 || range.end < range.start) {
          throw new RangeError(`Invalid range ${range.start}-${range.end}`);
        }
      }
      let res: Response;
      try {
        // s3mini's rangeTo is exclusive; ByteRange.end is inclusive.
        res = await asked(`read ${k}`, () =>
          range
            ? client.getObjectRaw(k, false, range.start, range.end + 1)
            : client.getObjectRaw(k, true),
        );
      } catch (error) {
        if (error instanceof S3ServiceError && error.status === 404) return null;
        if (error instanceof StorageRefusedError && (await isMissing(k))) return null;
        throw error;
      }
      const expected = range ? 206 : 200;
      if (res.status !== expected || !res.body) {
        await res.body?.cancel();
        throw new Error(`Storage answered ${res.status} to a GET that expects ${expected}`);
      }
      const header = (name: string) => res.headers.get(name) ?? undefined;
      const length = header("content-length");
      const result: GetResult = {
        status: expected,
        etag: res.headers.has("etag") ? sanitizeETag(header("etag") ?? "") : undefined,
        contentLength: length === undefined ? undefined : Number(length),
        contentRange: header("content-range"),
        contentType: header("content-type"),
        body: res.body as ReadableStream<Uint8Array>,
        bytes: async () => new Uint8Array(await res.arrayBuffer()),
      };
      return result;
    },

    async head(key): Promise<HeadResult | null> {
      // s3mini has no public HEAD that returns all headers: getEtag is a HEAD
      // that resolves to null on 404, getContentLength a second HEAD.
      const k = fullKey(key);
      try {
        return await asked(`read ${k}`, async () => {
          const etag = await client.getEtag(k);
          return etag === null ? null : { etag, size: await client.getContentLength(k) };
        });
      } catch (error) {
        if (error instanceof StorageRefusedError && (await isMissing(k))) return null;
        throw error;
      }
    },

    async delete(key) {
      const k = fullKey(key);
      await asked(`delete ${k}`, () => client.deleteObject(k));
    },

    async multipartUpload(key, source, opts) {
      const k = fullKey(key);
      return asked(`write ${k}`, () => uploadParts(k, source, opts));
    },

    async presignGet(key, { expiresIn, filename }) {
      const query =
        filename === undefined
          ? {}
          : { "response-content-disposition": contentDisposition(filename) };
      return signer.getPresignedUrl("GET", fullKey(key), expiresIn, query);
    },

    async presignPut(key, { expiresIn, contentType, size }) {
      return signer.getPresignedUrl(
        "PUT",
        fullKey(key),
        expiresIn,
        {},
        {
          "content-length": contentLength(size),
          ...(contentType ? { "content-type": contentType } : {}),
        },
      );
    },

    async createMultipartUpload(key, opts = {}) {
      const k = fullKey(key);
      return asked(`write ${k}`, () =>
        client.getMultipartUploadId(k, opts.contentType ?? "application/octet-stream"),
      );
    },

    async presignUploadPart(key, uploadId, partNumber, { expiresIn, size }) {
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
        throw new RangeError(`partNumber must be an integer from 1 to ${MAX_PARTS}`);
      }
      if (uploadId === "") throw new TypeError("uploadId is empty");
      return signer.getPresignedUrl(
        "PUT",
        fullKey(key),
        expiresIn,
        { partNumber: String(partNumber), uploadId },
        { "content-length": contentLength(size) },
      );
    },

    async uploadPart(key, uploadId, partNumber, body) {
      const k = fullKey(key);
      const part = await asked(`write ${k}`, () =>
        client.uploadPart(k, uploadId, body, partNumber),
      );
      return { partNumber: part.partNumber, etag: part.etag };
    },

    async completeMultipartUpload(key, uploadId, parts) {
      if (parts.length === 0) throw new RangeError("A multipart upload needs at least one part");
      const sorted = [...parts]
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => ({ partNumber: p.partNumber, etag: sanitizeETag(p.etag) }));
      const k = fullKey(key);
      const result = await asked(`write ${k}`, () =>
        client.completeMultipartUpload(k, uploadId, sorted),
      );
      return { etag: sanitizeETag(result.etag ?? "") };
    },

    async abortMultipartUpload(key, uploadId) {
      const k = fullKey(key);
      try {
        await asked(`end an upload in parts to ${k}`, () =>
          client.abortMultipartUpload(k, uploadId),
        );
      } catch (error) {
        if (error instanceof S3ServiceError && error.status === 404) return;
        throw error;
      }
    },

    async refusals() {
      const refused: string[] = [];
      /** Any answer but a refusal says that the key may; no answer at all is thrown. */
      const may = async (what: string, run: () => Promise<unknown>): Promise<boolean> => {
        try {
          await asked(what, run);
          return true;
        } catch (error) {
          if (error instanceof StorageRefusedError) {
            refused.push(what);
            return false;
          }
          if (serviceError(error)) return true;
          throw error;
        }
      };
      for (const area of AREAS) {
        const root = `${prefix}${area.name}/`;
        // Nothing is stored for this. A part of an upload that doesn't exist needs the
        // right to write, and deleting a file that doesn't exist the right to delete.
        const probe = `${root}${area.writes ?? ""}`;
        if (area.writes) {
          await may(`write ${area.name}/`, () => client.uploadPart(probe, "karta-check", "x", 1));
        }
        if (area.deletes) {
          await may(`delete ${area.name}/`, () => client.deleteObject(probe));
        }
        if (area.parts) {
          await may(`end uploads in parts to ${area.name}/`, () =>
            client.abortMultipartUpload(probe, "karta-check"),
          );
        }
        // Reading shows only with a file that is there.
        let first: string | undefined;
        const listed = await may(`list ${area.name}/`, async () => {
          const found = await client.listObjects("/", root, 1);
          if (found === null) throw new Error(`the bucket ${settings.bucket} doesn't exist`);
          first = found[0]?.Key;
        });
        const file = first;
        if (listed && file) {
          await may(`read ${area.name}/`, () => client.getEtag(file));
        }
      }
      return refused;
    },
  };
}

/**
 * What karta-app does in each part of the prefix, as in deploy/storage/karta-app.json.
 * `writes` names a file it could write there; `parts` are uploads in parts.
 */
const AREAS: { name: string; writes?: string; deletes?: true; parts?: true }[] = [
  { name: "uploads", writes: "karta-check", deletes: true, parts: true },
  { name: "attachments", writes: "karta-check/original", deletes: true },
  { name: "sprites", writes: "karta-check/icons/karta-check.svg", deletes: true },
  { name: "fonts", writes: "karta-check/source.ttf", deletes: true },
  { name: "thumbnails", writes: "karta-check", deletes: true },
  { name: "map-images", writes: "karta-check", deletes: true },
  { name: "catalogue", writes: "karta-check" },
  { name: "builds" },
  { name: "exports" },
];

/** Re-cuts any source into parts of exactly `size` bytes (the last may be smaller). */
export async function* chunked(
  source: Uint8Array | Blob | AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  size: number,
): AsyncGenerator<Uint8Array> {
  if (source instanceof Uint8Array) {
    for (let at = 0; at < source.byteLength; at += size) yield source.subarray(at, at + size);
    return;
  }
  if (source instanceof Blob) {
    for (let at = 0; at < source.size; at += size) {
      yield new Uint8Array(await source.slice(at, at + size).arrayBuffer());
    }
    return;
  }
  let buffer = new Uint8Array(size);
  let filled = 0;
  for await (const piece of source) {
    let at = 0;
    while (at < piece.byteLength) {
      const n = Math.min(size - filled, piece.byteLength - at);
      buffer.set(piece.subarray(at, at + n), filled);
      filled += n;
      at += n;
      if (filled === size) {
        yield buffer;
        buffer = new Uint8Array(size);
        filled = 0;
      }
    }
  }
  if (filled > 0) yield buffer.subarray(0, filled);
}
