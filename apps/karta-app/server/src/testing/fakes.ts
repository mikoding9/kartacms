/** In-memory stand-ins for the job queue and object storage, for tests. */
import type { JobQueue, NewRun, RunState } from "../jobs/queue.js";
import type { GetResult, HeadResult, Storage, UploadedPart } from "../storage/types.js";

export interface FakeQueue extends JobQueue {
  /** The runs added, also by a transaction that was rolled back. */
  added: (NewRun & { runId: string })[];
  cancelled: string[];
  /** When set, add rejects with this error. */
  failWith: Error | undefined;
  /** When set, cancel rejects with this error. */
  failCancelWith: Error | undefined;
  /** Runs whose state was asked for, in order. */
  asked: string[];
  /** What each run's state is; `active` for a run not listed. An Error makes runState reject. */
  states: Map<string, RunState | Error>;
  /** Runs while a state is being asked for: what happens between the check and the update. */
  whileAsked: ((runId: string) => Promise<void>) | undefined;
}

/** The id of the nth run that a fake queue adds. */
export const runOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function fakeQueue(): FakeQueue {
  let n = 0;
  const queue: FakeQueue = {
    added: [],
    cancelled: [],
    failWith: undefined,
    failCancelWith: undefined,
    asked: [],
    states: new Map(),
    whileAsked: undefined,
    async add(_tx, run) {
      if (queue.failWith) throw queue.failWith;
      const runId = runOf(++n);
      queue.added.push({ ...run, runId });
      return runId;
    },
    async cancel(_tx, runId) {
      if (queue.failCancelWith) throw queue.failCancelWith;
      queue.cancelled.push(runId);
    },
    async runState(runId) {
      queue.asked.push(runId);
      await queue.whileAsked?.(runId);
      const state = queue.states.get(runId) ?? "active";
      if (state instanceof Error) throw state;
      return state;
    },
  };
  return queue;
}

export interface FakeStorage extends Storage {
  /** Stored objects: key → size. A test "uploads" by setting an entry. */
  objects: Map<string, number>;
  /** Bytes written with put, by key. */
  bodies: Map<string, Uint8Array>;
  /** Open multipart uploads: upload id → key. */
  multipart: Map<string, string>;
  aborted: string[];
  completed: { key: string; uploadId: string; parts: UploadedPart[] }[];
  /** Size the object gets when a multipart upload completes. */
  completedSize: number | undefined;
  presigned: { kind: string; key: string; options: unknown }[];
  /** Called with the key before an object or a multipart upload is deleted; may throw. */
  beforeDelete: ((key: string) => Promise<void> | void) | undefined;
}

const notUsed = () => Promise.reject(new Error("not used by the fake storage"));

export function fakeStorage(): FakeStorage {
  let n = 0;
  const sent = new Map<string, Uint8Array[]>();
  const s: FakeStorage = {
    objects: new Map(),
    bodies: new Map(),
    multipart: new Map(),
    aborted: [],
    completed: [],
    completedSize: undefined,
    presigned: [],
    beforeDelete: undefined,
    async put(key, body) {
      const bytes =
        typeof body === "string"
          ? new TextEncoder().encode(body)
          : body instanceof Blob
            ? new Uint8Array(await body.arrayBuffer())
            : body;
      s.bodies.set(key, bytes);
      s.objects.set(key, bytes.byteLength);
      return { etag: `etag-${s.bodies.size}` };
    },
    async get(key): Promise<GetResult | null> {
      const bytes = s.bodies.get(key);
      if (!bytes) return null;
      return {
        status: 200,
        etag: "etag",
        contentLength: bytes.byteLength,
        contentRange: undefined,
        contentType: undefined,
        body: new Response(bytes as Uint8Array<ArrayBuffer>).body as ReadableStream<Uint8Array>,
        bytes: async () => bytes,
      };
    },
    multipartUpload: notUsed,
    async head(key): Promise<HeadResult | null> {
      const size = s.objects.get(key);
      return size === undefined ? null : { size, etag: "etag" };
    },
    async delete(key) {
      await s.beforeDelete?.(key);
      s.objects.delete(key);
      s.bodies.delete(key);
    },
    async presignGet(key, options) {
      s.presigned.push({ kind: "get", key, options });
      return `https://storage.test/${key}?get`;
    },
    async presignPut(key, options) {
      s.presigned.push({ kind: "put", key, options });
      return `https://storage.test/${key}?put`;
    },
    async createMultipartUpload(key) {
      const id = `mp-${++n}`;
      s.multipart.set(id, key);
      return id;
    },
    async presignUploadPart(key, uploadId, partNumber, options) {
      s.presigned.push({ kind: "part", key, options });
      return `https://storage.test/${key}?uploadId=${uploadId}&partNumber=${partNumber}`;
    },
    async uploadPart(key, uploadId, partNumber, body) {
      if (s.multipart.get(uploadId) !== key) throw new Error("NoSuchUpload");
      const parts = sent.get(uploadId) ?? [];
      parts[partNumber - 1] = body.slice();
      sent.set(uploadId, parts);
      return { partNumber, etag: `part-${partNumber}` };
    },
    async completeMultipartUpload(key, uploadId, parts) {
      if (s.multipart.get(uploadId) !== key) throw new Error("NoSuchUpload");
      if (parts.some((p) => p.etag === "bad")) throw new Error("InvalidPart");
      s.multipart.delete(uploadId);
      s.completed.push({ key, uploadId, parts });
      const body = Buffer.concat(sent.get(uploadId) ?? []);
      if (body.length > 0) s.bodies.set(key, new Uint8Array(body));
      s.objects.set(key, s.completedSize ?? body.length);
      return { etag: "etag-mp" };
    },
    async abortMultipartUpload(key, uploadId) {
      await s.beforeDelete?.(key);
      s.multipart.delete(uploadId);
      s.aborted.push(uploadId);
    },
  };
  return s;
}
