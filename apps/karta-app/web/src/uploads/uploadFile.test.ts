import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job, Upload, UploadSettings } from "../api/types.ts";
import { createFakeXhr } from "../test/fakeXhr.ts";
import { stubFetch } from "../test/utils.tsx";
import { checkFile, formatBytes, isAbortError, uploadFile } from "./uploadFile.ts";

afterEach(() => vi.unstubAllGlobals());

const UPLOAD: Upload = {
  id: "up1",
  filename: "roads.gpkg",
  size: 10,
  contentType: "application/geopackage+sqlite3",
  status: "pending",
  error: null,
  createdAt: "2026-12-21T10:00:00Z",
  updatedAt: "2026-12-21T10:00:00Z",
  uploadedBy: { id: "u1", name: "Ada" },
  team: null,
};

const JOB: Job = {
  id: "job1",
  type: "vector_ingest",
  status: "queued",
  progress: 0,
  layerId: null,
  layerIds: [],
  uploadId: "up1",
  result: null,
  error: null,
  attempts: 0,
  createdAt: "2026-12-21T10:00:00Z",
  startedAt: null,
  finishedAt: null,
  createdBy: { id: "u1", name: "Ada" },
};

const SETTINGS: UploadSettings = {
  maxBytes: 100,
  multipartThreshold: 50,
  partSize: 4,
  extensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip"],
  vectorExtensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip"],
  rasterExtensions: [],
};

const file = (size: number, name = "roads.gpkg") => new File(["x".repeat(size)], name);

/** Routes for a multipart upload whose /parts answers URLs part-<n>. */
function multipartRoutes(partCount: number) {
  return {
    "POST /api/uploads": {
      status: 201,
      body: { upload: UPLOAD, method: "multipart", partSize: 4, partCount },
    },
    "POST /api/uploads/up1/parts": ({ body }: { body: unknown }) => ({
      body: {
        parts: (body as { partNumbers: number[] }).partNumbers.map((partNumber) => ({
          partNumber,
          url: `https://s3.test/part-${partNumber}`,
        })),
      },
    }),
    "POST /api/uploads/up1/complete": {
      body: { upload: { ...UPLOAD, status: "uploaded" }, job: JOB },
    },
    "POST /api/uploads/up1/abort": { body: { upload: { ...UPLOAD, status: "aborted" } } },
  } as const;
}

describe("checkFile", () => {
  it("accepts a supported file within the limit", () => {
    expect(checkFile(file(10, "Roads.GPKG"), SETTINGS)).toBeNull();
  });
  it("explains an unsupported format, an empty file and a file over the limit", () => {
    expect(checkFile(file(10, "roads.shp"), SETTINGS)).toMatch(/not a supported format.*\.zip/);
    expect(checkFile(file(10, "roads.shp"), SETTINGS)).not.toMatch(/spreadsheet/);
    expect(checkFile(file(10, "points.xlsx"), SETTINGS, [".csv", ".kml"])).toBe(
      "“points.xlsx” is not a supported format. Upload one of: .csv, .kml. A Shapefile goes in a .zip with its .shp, .dbf, .shx and .prj files. Save a spreadsheet as CSV.",
    );
    expect(checkFile(file(0), SETTINGS)).toMatch(/is empty/);
    expect(checkFile(file(101), SETTINGS)).toMatch(/101 B; the limit is 100 B/);
  });
});

describe("formatBytes", () => {
  it("uses binary units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(64 * 1024 * 1024)).toBe("64 MB");
    expect(formatBytes(2 * 1024 ** 3)).toBe("2 GB");
  });
});

describe("uploadFile", () => {
  it("PUTs a small file with the given headers, reports progress and completes", async () => {
    const { calls } = stubFetch({
      "POST /api/uploads": {
        status: 201,
        body: {
          upload: UPLOAD,
          method: "single",
          url: "https://s3.test/object",
          headers: { "Content-Type": "application/geopackage+sqlite3" },
        },
      },
      "POST /api/uploads/up1/complete": { body: { upload: UPLOAD, job: JOB } },
    });
    const xhr = createFakeXhr();
    const progress: number[] = [];
    const result = await uploadFile(file(10), {
      createXhr: xhr.createXhr,
      onProgress: (p) => progress.push(p.loaded),
    });

    expect(result.job.id).toBe("job1");
    expect(calls[0]?.body).toEqual({
      filename: "roads.gpkg",
      size: 10,
      contentType: "application/geopackage+sqlite3",
    });
    expect(xhr.requests).toHaveLength(1);
    expect(xhr.requests[0]).toMatchObject({
      method: "PUT",
      url: "https://s3.test/object",
      headers: { "Content-Type": "application/geopackage+sqlite3" },
    });
    expect(progress).toEqual([0, 5, 10]);
    expect(calls.at(-1)).toMatchObject({ path: "/api/uploads/up1/complete", body: {} });
  });

  it("uploads parts in batches with limited parallelism and completes with their ETags", async () => {
    const { calls } = stubFetch(multipartRoutes(5));
    let active = 0;
    let maxActive = 0;
    const xhr = createFakeXhr(() => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active -= 1;
      }, 0);
      return {};
    });
    const progress: number[] = [];
    await uploadFile(file(18), {
      createXhr: xhr.createXhr,
      concurrency: 2,
      partBatchSize: 3,
      onProgress: (p) => progress.push(p.loaded),
    });

    const partCalls = calls.filter((c) => c.path === "/api/uploads/up1/parts");
    expect(partCalls.map((c) => c.body)).toEqual([
      { partNumbers: [1, 2, 3] },
      { partNumbers: [4, 5] },
    ]);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(xhr.requests.map((r) => r.body.size).sort()).toEqual([2, 4, 4, 4, 4]);
    expect(xhr.requests.every((r) => Object.keys(r.headers).length === 0)).toBe(true);
    expect(calls.at(-1)).toMatchObject({
      path: "/api/uploads/up1/complete",
      body: {
        parts: [1, 2, 3, 4, 5].map((n) => ({
          partNumber: n,
          etag: `"etag:https://s3.test/part-${n}"`,
        })),
      },
    });
    expect(progress.at(-1)).toBe(18);
  });

  it("retries a failed part with a fresh URL", async () => {
    const { calls } = stubFetch(multipartRoutes(2));
    let failures = 0;
    const xhr = createFakeXhr((request) => {
      if (request.url.endsWith("part-2") && failures < 1) {
        failures += 1;
        return { status: 500 };
      }
      return {};
    });
    await uploadFile(file(8), { createXhr: xhr.createXhr });
    expect(xhr.requests.filter((r) => r.url.endsWith("part-2"))).toHaveLength(2);
    // The retry asks for a new URL for that part alone.
    expect(
      calls.some(
        (c) => c.path.endsWith("/parts") && JSON.stringify(c.body) === '{"partNumbers":[2]}',
      ),
    ).toBe(true);
    expect(calls.at(-1)?.path).toBe("/api/uploads/up1/complete");
  });

  it("gives up after the retries, aborts the upload and rejects with the error", async () => {
    const { calls } = stubFetch(multipartRoutes(3));
    const xhr = createFakeXhr((request) =>
      request.url.endsWith("part-2") ? { network: true } : { hang: true },
    );
    await expect(
      uploadFile(file(12), { createXhr: xhr.createXhr, partRetries: 2 }),
    ).rejects.toThrow(/file could not be sent/);
    expect(xhr.requests.filter((r) => r.url.endsWith("part-2"))).toHaveLength(3);
    // The other parts were stopped.
    expect(xhr.requests.filter((r) => !r.url.endsWith("part-2")).every((r) => r.aborted)).toBe(
      true,
    );
    expect(calls.at(-1)?.path).toBe("/api/uploads/up1/abort");
    expect(calls.some((c) => c.path.endsWith("/complete"))).toBe(false);
  });

  it("stops at a missing ETag without retrying, and explains the CORS setting", async () => {
    stubFetch(multipartRoutes(1));
    const xhr = createFakeXhr(() => ({ etag: null }));
    await expect(uploadFile(file(4), { createXhr: xhr.createXhr })).rejects.toThrow(
      /ExposeHeaders/,
    );
    expect(xhr.requests).toHaveLength(1);
  });

  it("cancels: aborts the in-flight requests, then the upload", async () => {
    const { calls } = stubFetch(multipartRoutes(3));
    const xhr = createFakeXhr(() => ({ hang: true }));
    const controller = new AbortController();
    const promise = uploadFile(file(12), { createXhr: xhr.createXhr, signal: controller.signal });
    await vi.waitFor(() => expect(xhr.requests).toHaveLength(3));
    controller.abort();
    const error = await promise.catch((caught: unknown) => caught);
    expect(isAbortError(error)).toBe(true);
    expect(xhr.requests.every((r) => r.aborted)).toBe(true);
    expect(calls.at(-1)?.path).toBe("/api/uploads/up1/abort");
  });

  it("aborts the upload when the server refuses to complete it", async () => {
    const { calls } = stubFetch({
      "POST /api/uploads": {
        status: 201,
        body: { upload: UPLOAD, method: "single", url: "https://s3.test/o", headers: {} },
      },
      "POST /api/uploads/up1/complete": {
        status: 409,
        body: { error: "upload_incomplete", message: "The file in storage is incomplete." },
      },
      "POST /api/uploads/up1/abort": { body: { upload: UPLOAD } },
    });
    await expect(uploadFile(file(10), { createXhr: createFakeXhr().createXhr })).rejects.toThrow(
      "The file in storage is incomplete.",
    );
    expect(calls.at(-1)?.path).toBe("/api/uploads/up1/abort");
  });

  it("does not go on when cancelled while photos and files were refused, even if agreed (D-186)", async () => {
    const controller = new AbortController();
    const { calls } = stubFetch({
      "POST /api/uploads": {
        status: 201,
        body: { upload: UPLOAD, method: "single", url: "https://s3.test/o", headers: {} },
      },
      "POST /api/uploads/up1/complete": () => {
        // "Cancel upload" while the first request is under way.
        controller.abort();
        return { status: 409, body: { error: "attachments_lost", message: "Lost.", count: 4 } };
      },
      "POST /api/uploads/up1/abort": { body: { upload: UPLOAD } },
    });
    const error = await uploadFile(file(10), {
      createXhr: createFakeXhr().createXhr,
      signal: controller.signal,
      onAttachmentsLost: () => Promise.resolve(true),
    }).catch((caught: unknown) => caught);
    expect(isAbortError(error)).toBe(true);
    expect(calls.filter((c) => c.path.endsWith("/complete"))).toHaveLength(1);
    expect(calls.at(-1)?.path).toBe("/api/uploads/up1/abort");
  });

  it("names the layer when the upload starts, and sends nothing when the server refuses the replace", async () => {
    const xhr = createFakeXhr();
    const { calls } = stubFetch({
      "POST /api/uploads": {
        status: 409,
        body: {
          error: "replace_active",
          message: "Data for this layer is already being replaced.",
        },
      },
    });
    await expect(
      uploadFile(file(10), { createXhr: xhr.createXhr, replaceLayerId: "layer-1", teamId: "t1" }),
    ).rejects.toMatchObject({ code: "replace_active" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({
      filename: "roads.gpkg",
      size: 10,
      contentType: "application/geopackage+sqlite3",
      teamId: "t1",
      replaceLayerId: "layer-1",
    });
    expect(xhr.requests).toHaveLength(0);
  });

  it("asks about photos and files before the file is sent, and again after it (D-186)", async () => {
    const xhr = createFakeXhr();
    const lost = (count: number) => ({
      status: 409,
      body: { error: "attachments_lost", message: "Lost.", count },
    });
    const starts = [lost(4)];
    const completes = [lost(5)];
    const { calls } = stubFetch({
      "POST /api/uploads": () =>
        starts.shift() ?? {
          status: 201,
          body: { upload: UPLOAD, method: "single", url: "https://s3.test/o", headers: {} },
        },
      "POST /api/uploads/up1/complete": () =>
        completes.shift() ?? { body: { upload: UPLOAD, job: JOB } },
    });
    const asked: [number, boolean, number][] = [];
    await uploadFile(file(10), {
      createXhr: xhr.createXhr,
      replaceLayerId: "layer-1",
      onAttachmentsLost: (count, sent) => {
        asked.push([count, sent, xhr.requests.length]);
        return Promise.resolve(true);
      },
    });
    // Asked first with nothing sent, then with the one PUT done.
    expect(asked).toEqual([
      [4, false, 0],
      [5, true, 1],
    ]);
    expect(
      calls.map((c) => [c.path, (c.body as { dropAttachments?: boolean }).dropAttachments]),
    ).toEqual([
      ["/api/uploads", undefined],
      ["/api/uploads", true],
      ["/api/uploads/up1/complete", undefined],
      ["/api/uploads/up1/complete", true],
    ]);

    // Keeping them: nothing is sent, and there is no upload to abort.
    const again = stubFetch({ "POST /api/uploads": lost(4) });
    const other = createFakeXhr();
    await expect(
      uploadFile(file(10), {
        createXhr: other.createXhr,
        replaceLayerId: "layer-1",
        onAttachmentsLost: () => Promise.resolve(false),
      }),
    ).rejects.toMatchObject({ code: "attachments_lost" });
    expect(again.calls).toHaveLength(1);
    expect(other.requests).toHaveLength(0);
  });

  it("sends a replace's layer, table and flag to /complete, and leaves out what is absent", async () => {
    const routes = {
      "POST /api/uploads": {
        status: 201,
        body: { upload: UPLOAD, method: "single", url: "https://s3.test/o", headers: {} },
      },
      "POST /api/uploads/up1/complete": { body: { upload: UPLOAD, job: JOB } },
    } as const;
    let stub = stubFetch(routes);
    await uploadFile(file(10, "roads.zip"), {
      createXhr: createFakeXhr().createXhr,
      kind: "vector",
      replaceLayerId: "layer-1",
      sourceTable: "roads",
      allowDroppedColumns: true,
    });
    expect(stub.calls.at(-1)).toMatchObject({
      path: "/api/uploads/up1/complete",
      body: {
        kind: "vector",
        replaceLayerId: "layer-1",
        sourceTable: "roads",
        allowDroppedColumns: true,
      },
    });

    stub = stubFetch(routes);
    await uploadFile(file(10), {
      createXhr: createFakeXhr().createXhr,
      replaceLayerId: "layer-1",
      sourceTable: "",
      allowDroppedColumns: false,
    });
    expect(stub.calls.at(-1)?.body).toEqual({ replaceLayerId: "layer-1" });
  });

  it("sends a CSV's SRID to /complete only when given", async () => {
    const routes = {
      "POST /api/uploads": {
        status: 201,
        body: { upload: UPLOAD, method: "single", url: "https://s3.test/o", headers: {} },
      },
      "POST /api/uploads/up1/complete": { body: { upload: UPLOAD, job: JOB } },
    } as const;
    let stub = stubFetch(routes);
    await uploadFile(file(10, "places.csv"), {
      createXhr: createFakeXhr().createXhr,
      sourceSrid: 3857,
    });
    expect(stub.calls[0]?.body).toMatchObject({ contentType: "text/csv" });
    expect(stub.calls.at(-1)?.body).toEqual({ sourceSrid: 3857 });

    stub = stubFetch(routes);
    await uploadFile(file(10, "places.csv"), { createXhr: createFakeXhr().createXhr });
    expect(stub.calls.at(-1)?.body).toEqual({});
  });
});
