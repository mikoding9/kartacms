/** In-memory stand-ins for Hatchet and object storage, for tests. */
import type { JobQueue } from "../jobs/queue.js";
import type { HeadResult, Storage, UploadedPart } from "../storage/types.js";

export interface FakeQueue extends JobQueue {
  enqueued: { task: string; input: Record<string, unknown>; runId: string }[];
  cancelled: string[];
  /** When set, enqueue rejects with this error. */
  failWith: Error | undefined;
  /** When set, cancel rejects with this error. */
  failCancelWith: Error | undefined;
}

export function fakeQueue(): FakeQueue {
  let n = 0;
  const queue: FakeQueue = {
    enqueued: [],
    cancelled: [],
    failWith: undefined,
    failCancelWith: undefined,
    async enqueue(task, input) {
      if (queue.failWith) throw queue.failWith;
      const runId = `run-${++n}`;
      queue.enqueued.push({ task, input, runId });
      return runId;
    },
    async cancel(runId) {
      if (queue.failCancelWith) throw queue.failCancelWith;
      queue.cancelled.push(runId);
    },
  };
  return queue;
}

export interface FakeStorage extends Storage {
  /** Stored objects: key → size. A test "uploads" by setting an entry. */
  objects: Map<string, number>;
  /** Open multipart uploads: upload id → key. */
  multipart: Map<string, string>;
  aborted: string[];
  completed: { key: string; uploadId: string; parts: UploadedPart[] }[];
  /** Size the object gets when a multipart upload completes. */
  completedSize: number | undefined;
  presigned: { kind: string; key: string; options: unknown }[];
}

const notUsed = () => Promise.reject(new Error("not used by the fake storage"));

export function fakeStorage(): FakeStorage {
  let n = 0;
  const s: FakeStorage = {
    objects: new Map(),
    multipart: new Map(),
    aborted: [],
    completed: [],
    completedSize: undefined,
    presigned: [],
    put: notUsed,
    get: notUsed,
    multipartUpload: notUsed,
    async head(key): Promise<HeadResult | null> {
      const size = s.objects.get(key);
      return size === undefined ? null : { size, etag: "etag" };
    },
    async delete(key) {
      s.objects.delete(key);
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
    async completeMultipartUpload(key, uploadId, parts) {
      if (s.multipart.get(uploadId) !== key) throw new Error("NoSuchUpload");
      if (parts.some((p) => p.etag === "bad")) throw new Error("InvalidPart");
      s.multipart.delete(uploadId);
      s.completed.push({ key, uploadId, parts });
      s.objects.set(key, s.completedSize ?? 0);
      return { etag: "etag-mp" };
    },
    async abortMultipartUpload(_key, uploadId) {
      s.multipart.delete(uploadId);
      s.aborted.push(uploadId);
    },
  };
  return s;
}
