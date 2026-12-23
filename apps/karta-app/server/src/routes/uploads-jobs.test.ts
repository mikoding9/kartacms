import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { ApiError } from "../errors.js";
import { type JobFilter, type JobRow, type JobService, jobToJson } from "../jobs/service.js";
import type { LayerRegistry } from "../registry/layers.js";
import { unusedService } from "../testing/catalog.js";
import { createTileTokenService } from "../tiles/token.js";
import type { UploadJson, UploadService } from "../uploads/service.js";
import { apiRoutes } from "./api.js";

const APP_URL = "http://localhost:5173";
const ADMIN: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "a@example.test",
  name: "A",
  roleId: "r1",
  roleName: "Admin",
  isAdmin: true,
};

const UPLOAD: UploadJson = {
  id: "22222222-2222-4222-8222-222222222222",
  filename: "rivers.gpkg",
  size: 10,
  contentType: "application/octet-stream",
  status: "pending",
  error: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  uploadedBy: ADMIN.id,
};

const JOB: JobRow = {
  id: "33333333-3333-4333-8333-333333333333",
  type: "vector_ingest",
  status: "failed",
  progress: 0.5,
  layerId: null,
  uploadId: UPLOAD.id,
  payload: { job_id: "33333333-3333-4333-8333-333333333333", upload_id: UPLOAD.id },
  result: null,
  error: "boom",
  attempts: 1,
  hatchetRunId: "run-secret",
  createdBy: ADMIN.id,
  startedAt: null,
  finishedAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const calls: { name: string; args: unknown[] }[] = [];
const record =
  <T>(name: string, value: T) =>
  async (...args: unknown[]) => {
    calls.push({ name, args });
    return value;
  };
const fail = (status: ApiError["status"], code: string) => async () => {
  throw new ApiError(status, code, code);
};

function make(overrides: { uploads?: Partial<UploadService>; jobs?: Partial<JobService> } = {}) {
  const uploads: UploadService = {
    settings: () => ({
      maxBytes: 100,
      multipartThreshold: 64,
      partSize: 16,
      extensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip", ".csv", ".kml", ".kmz"],
      vectorExtensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip", ".csv", ".kml", ".kmz"],
      rasterExtensions: [".tif", ".tiff", ".jp2", ".img", ".asc"],
    }),
    create: record("create", {
      upload: UPLOAD,
      method: "single" as const,
      url: "https://storage.test/put",
      headers: { "Content-Type": "application/octet-stream" },
    }),
    signParts: record("signParts", [{ partNumber: 1, url: "https://storage.test/p1" }]),
    complete: record("complete", {
      upload: { ...UPLOAD, status: "uploaded" as const },
      job: jobToJson(JOB),
    }),
    abort: record("abort", { ...UPLOAD, status: "aborted" as const }),
    list: record("list", { uploads: [UPLOAD], total: 1 }),
    get: record("get", { upload: UPLOAD, jobs: [], layers: [] }),
    ...overrides.uploads,
  };
  const jobs: JobService = {
    record: record("record", JOB),
    enqueue: record("enqueue", JOB),
    start: record("start", JOB),
    list: record("listJobs", { jobs: [JOB], total: 1 }),
    get: record("getJob", JOB),
    retry: record("retry", { ...JOB, status: "queued" as const }),
    cancel: record("cancel", { ...JOB, status: "cancelled" as const }),
    ...overrides.jobs,
  };
  const unused = () => Promise.reject(new Error("not used"));
  const registry = new Proxy({}, { get: () => unused }) as LayerRegistry;
  const app = new Hono();
  app.route(
    "/api",
    apiRoutes({
      authHandler: async () => new Response(null),
      resolveUser: async (h) => {
        const who = h.get("x-test-user");
        if (who === "admin") return ADMIN;
        if (who === "editor") return { ...ADMIN, roleName: "Viewer", isAdmin: false };
        return null;
      },
      publicAppUrl: APP_URL,
      registry,
      uploads,
      jobs,
      tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
      styles: unusedService(),
      spriteSets: unusedService(),
      fonts: unusedService(),
      maps: unusedService(),
      basemaps: unusedService(),
      apiKeys: unusedService(),
      users: unusedService(),
      roles: unusedService(),
    }),
  );
  return app;
}

const req = (
  app: Hono,
  method: string,
  path: string,
  options: { body?: unknown; who?: string; raw?: string } = {},
) =>
  app.request(path, {
    method,
    headers: {
      "x-test-user": options.who ?? "admin",
      ...(options.body !== undefined || options.raw !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    ...(options.raw !== undefined
      ? { body: options.raw }
      : options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
  });

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

beforeEach(() => {
  calls.length = 0;
});

describe("upload routes", () => {
  it("answers the settings", async () => {
    const res = await req(make(), "GET", "/api/uploads/settings");
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      maxBytes: 100,
      multipartThreshold: 64,
      partSize: 16,
      extensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip", ".csv", ".kml", ".kmz"],
      vectorExtensions: [".gpkg", ".geojson", ".json", ".fgb", ".zip", ".csv", ".kml", ".kmz"],
      rasterExtensions: [".tif", ".tiff", ".jp2", ".img", ".asc"],
    });
    expect((await req(make(), "GET", "/api/uploads", { who: "none" })).status).toBe(401);
  });

  it("creates an upload with 201, passing the admin's id", async () => {
    const res = await req(make(), "POST", "/api/uploads", {
      body: { filename: "rivers.gpkg", size: 10, contentType: "" },
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body).toMatchObject({
      method: "single",
      headers: { "Content-Type": expect.any(String) },
    });
    expect(body.upload).not.toHaveProperty("storageKey");
    expect(calls).toEqual([
      { name: "create", args: [{ filename: "rivers.gpkg", size: 10, contentType: "" }, ADMIN.id] },
    ]);
  });

  it("refuses every change from a non-admin, and cross-site requests", async () => {
    const app = make();
    const body = { filename: "a.gpkg", size: 1, contentType: "" };
    for (const [method, path, b] of [
      ["POST", "/api/uploads", body],
      ["POST", `/api/uploads/${UPLOAD.id}/parts`, { partNumbers: [1] }],
      ["POST", `/api/uploads/${UPLOAD.id}/complete`, {}],
      ["POST", `/api/uploads/${UPLOAD.id}/abort`, undefined],
      ["POST", `/api/jobs/${JOB.id}/retry`, undefined],
      ["POST", `/api/jobs/${JOB.id}/cancel`, undefined],
    ] as const) {
      const res = await req(app, method, path, { who: "editor", body: b });
      expect(res.status, path).toBe(403);
    }
    const cross = await app.request("/api/uploads", {
      method: "POST",
      headers: { "x-test-user": "admin", origin: "https://evil.test" },
      body: JSON.stringify(body),
    });
    expect(cross.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("validates bodies strictly", async () => {
    const app = make();
    for (const body of [
      { filename: "a.gpkg", size: 1 },
      { filename: "", size: 1, contentType: "" },
      { filename: "a.gpkg", size: -1, contentType: "" },
      { filename: "a.gpkg", size: 1.5, contentType: "" },
      { filename: "a.gpkg", size: 1, contentType: "", extra: true },
    ]) {
      const res = await req(app, "POST", "/api/uploads", { body });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("invalid_body");
    }
    const parts = (partNumbers: unknown) =>
      req(app, "POST", `/api/uploads/${UPLOAD.id}/parts`, { body: { partNumbers } });
    expect((await parts([])).status).toBe(400);
    expect((await parts([0])).status).toBe(400);
    expect((await parts(Array.from({ length: 101 }, (_, i) => i + 1))).status).toBe(400);
    expect((await parts(Array.from({ length: 100 }, (_, i) => i + 1))).status).toBe(200);
    expect(
      (await req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`, { raw: "{not json" })).status,
    ).toBe(400);
    expect(
      (
        await req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`, {
          body: { parts: [{ partNumber: 1 }] },
        })
      ).status,
    ).toBe(400);
  });

  it("completes with or without a body", async () => {
    const app = make();
    const empty = await req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`);
    expect(empty.status).toBe(200);
    const body = await json(empty);
    expect(body.upload.status).toBe("uploaded");
    expect(body.job).not.toHaveProperty("payload");
    expect(body.job).not.toHaveProperty("hatchetRunId");
    const parts = [{ partNumber: 1, etag: '"abc"' }];
    await req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`, { body: { parts } });
    // A zip completed as a raster (D-106).
    await req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`, { body: { kind: "raster" } });
    expect(
      (await req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`, { body: { kind: "image" } }))
        .status,
    ).toBe(400);
    expect(calls.map((c) => c.args)).toEqual([
      [UPLOAD.id, undefined, ADMIN.id, undefined, undefined, undefined],
      [UPLOAD.id, parts, ADMIN.id, undefined, undefined, undefined],
      [UPLOAD.id, undefined, ADMIN.id, "raster", undefined, undefined],
    ]);
  });

  it("passes a replace to the service, and refuses its fields without one (D-116)", async () => {
    const app = make();
    const layerId = "44444444-4444-4444-8444-444444444444";
    const complete = (body: unknown) =>
      req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`, { body });
    expect((await complete({ replaceLayerId: layerId })).status).toBe(200);
    expect(
      (await complete({ replaceLayerId: layerId, sourceTable: "b", allowDroppedColumns: true }))
        .status,
    ).toBe(200);
    // false is the default: accepted, and passed on as given.
    expect((await complete({ allowDroppedColumns: false })).status).toBe(200);
    expect(calls.map((c) => c.args)).toEqual([
      [UPLOAD.id, undefined, ADMIN.id, undefined, { layerId }, undefined],
      [
        UPLOAD.id,
        undefined,
        ADMIN.id,
        undefined,
        { layerId, sourceTable: "b", allowDroppedColumns: true },
        undefined,
      ],
      [UPLOAD.id, undefined, ADMIN.id, undefined, undefined, undefined],
    ]);
    calls.length = 0;
    for (const body of [
      { sourceTable: "b" },
      { allowDroppedColumns: true },
      { replaceLayerId: "not-a-uuid" },
      { replaceLayerId: layerId, sourceTable: "" },
      { replaceLayerId: layerId, sourceTable: "x".repeat(1001) },
      { replaceLayerId: layerId, allowDroppedColumns: "yes" },
    ]) {
      const res = await complete(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await json(res)).error).toBe("invalid_body");
    }
    expect(calls).toEqual([]);
    for (const [status, code] of [
      [422, "layer_not_found"],
      [409, "layer_not_replaceable"],
      [400, "kind_mismatch"],
      [409, "replace_active"],
    ] as const) {
      const res = await req(
        make({ uploads: { complete: fail(status, code) } }),
        "POST",
        `/api/uploads/${UPLOAD.id}/complete`,
        { body: { replaceLayerId: layerId } },
      );
      expect(res.status).toBe(status);
      expect(await json(res)).toEqual({ error: code, message: code });
    }
  });

  it("passes a CSV's coordinate system to the service, alone or with a replace (D-119)", async () => {
    const app = make();
    const layerId = "44444444-4444-4444-8444-444444444444";
    const complete = (body: unknown) =>
      req(app, "POST", `/api/uploads/${UPLOAD.id}/complete`, { body });
    expect((await complete({ sourceSrid: 3857 })).status).toBe(200);
    expect((await complete({ sourceSrid: 32748, replaceLayerId: layerId })).status).toBe(200);
    expect(calls.map((c) => c.args)).toEqual([
      [UPLOAD.id, undefined, ADMIN.id, undefined, undefined, 3857],
      [UPLOAD.id, undefined, ADMIN.id, undefined, { layerId }, 32748],
    ]);
    calls.length = 0;
    for (const sourceSrid of [0, -1, 1_000_000, 4326.5, "4326", null]) {
      const res = await complete({ sourceSrid });
      expect(res.status, JSON.stringify(sourceSrid)).toBe(400);
      expect((await json(res)).error).toBe("invalid_body");
    }
    expect(calls).toEqual([]);
    for (const [status, code] of [
      [400, "invalid_body"],
      [422, "srid_not_found"],
    ] as const) {
      const res = await req(
        make({ uploads: { complete: fail(status, code) } }),
        "POST",
        `/api/uploads/${UPLOAD.id}/complete`,
        { body: { sourceSrid: 99_999 } },
      );
      expect(res.status).toBe(status);
      expect(await json(res)).toEqual({ error: code, message: code });
    }
  });

  it("maps service errors to {error, message} and their status", async () => {
    for (const [status, code] of [
      [413, "file_too_large"],
      [415, "unsupported_format"],
      [400, "empty_file"],
    ] as const) {
      const res = await req(
        make({ uploads: { create: fail(status, code) } }),
        "POST",
        "/api/uploads",
        {
          body: { filename: "a.kml", size: 1, contentType: "" },
        },
      );
      expect(res.status).toBe(status);
      expect(await json(res)).toEqual({ error: code, message: code });
    }
    const res = await req(
      make({ uploads: { complete: fail(409, "upload_incomplete") } }),
      "POST",
      `/api/uploads/${UPLOAD.id}/complete`,
    );
    expect(res.status).toBe(409);
    expect((await json(res)).error).toBe("upload_incomplete");
    const notFound = await req(
      make({ uploads: { get: fail(404, "upload_not_found") } }),
      "GET",
      "/api/uploads/x",
    );
    expect(notFound.status).toBe(404);
  });

  it("lists, reads and aborts", async () => {
    const app = make();
    expect(await json(await req(app, "GET", "/api/uploads"))).toMatchObject({
      uploads: [{ id: UPLOAD.id }],
      total: 1,
    });
    const page = await req(app, "GET", "/api/uploads?status=done,failed&q=a&sort=-size&offset=50");
    expect(page.status).toBe(200);
    expect(calls.at(-1)?.args[0]).toEqual({
      status: ["done", "failed"],
      q: "a",
      sort: { field: "size", descending: true },
      offset: 50,
    });
    for (const q of ["status=nope", "sort=layer", "offset=-1", "limit=201", "page=2"]) {
      const bad = await req(app, "GET", `/api/uploads?${q}`);
      expect(bad.status, q).toBe(400);
      expect((await json(bad)).error).toBe("invalid_query");
    }
    expect(await json(await req(app, "GET", `/api/uploads/${UPLOAD.id}`))).toMatchObject({
      upload: { id: UPLOAD.id },
      jobs: [],
      layers: [],
    });
    const aborted = await req(app, "POST", `/api/uploads/${UPLOAD.id}/abort`);
    expect(await json(aborted)).toMatchObject({ upload: { status: "aborted" } });
  });
});

describe("who may read uploads and jobs (D-085)", () => {
  it("is admin-only, reads included", async () => {
    const app = make();
    for (const path of [
      "/api/uploads/settings",
      "/api/uploads",
      "/api/jobs",
      `/api/jobs/${JOB.id}`,
    ]) {
      const res = await req(app, "GET", path, { who: "editor" });
      expect(res.status, path).toBe(403);
      expect((await json(res)).error).toBe("admin_required");
    }
    expect(calls).toEqual([]);
  });
});

describe("job routes", () => {
  it("lists a page with filters, sort and search, without payload or run id", async () => {
    const app = make();
    const res = await req(
      app,
      "GET",
      "/api/jobs?status=failed,cancelled&type=vector_ingest&limit=10&offset=20&sort=-finished&q=%20boom%20",
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(Object.keys(body.jobs[0]).sort()).toEqual(
      [
        "id",
        "type",
        "status",
        "progress",
        "layerId",
        "uploadId",
        "result",
        "error",
        "attempts",
        "createdAt",
        "startedAt",
        "finishedAt",
        "createdBy",
      ].sort(),
    );
    expect(body.total).toBe(1);
    expect(calls[0]?.args[0] as JobFilter).toEqual({
      status: ["failed", "cancelled"],
      type: ["vector_ingest"],
      limit: 10,
      offset: 20,
      sort: { field: "finished", descending: true },
      q: "boom",
    });
    expect((await req(app, "GET", "/api/jobs?status=&q=%20%20")).status).toBe(200);
    expect(calls[1]?.args[0]).toEqual({});
    for (const q of [
      "status=done",
      "status=failed,done",
      "status=,",
      "type=nope",
      "sort=size",
      "sort=--created",
      "limit=0",
      "limit=201",
      "limit=x",
      "offset=100001",
      "page=2",
    ]) {
      const bad = await req(app, "GET", `/api/jobs?${q}`);
      expect(bad.status, q).toBe(400);
      expect((await json(bad)).error).toBe("invalid_query");
    }
  });

  it("lists only the caller's jobs with mine=true (D-145)", async () => {
    const app = make();
    expect((await req(app, "GET", "/api/jobs?mine=true&status=failed")).status).toBe(200);
    expect(calls[0]?.args[0]).toEqual({ status: ["failed"], createdBy: ADMIN.id });
    expect((await req(app, "GET", "/api/jobs?mine=false")).status).toBe(200);
    expect(calls[1]?.args[0]).toEqual({});
    const bad = await req(app, "GET", "/api/jobs?mine=yes");
    expect(bad.status).toBe(400);
    expect((await json(bad)).error).toBe("invalid_query");
    // Still admin-only: other users follow their exports instead (D-085).
    expect((await req(app, "GET", "/api/jobs?mine=true", { who: "editor" })).status).toBe(403);
  });

  it("reads one job", async () => {
    const res = await req(make(), "GET", `/api/jobs/${JOB.id}`);
    expect(await json(res)).toMatchObject({ job: { id: JOB.id, status: "failed" } });
    const missing = await req(
      make({ jobs: { get: fail(404, "job_not_found") } }),
      "GET",
      "/api/jobs/x",
    );
    expect(missing.status).toBe(404);
  });

  it("retries and cancels, mapping 409s", async () => {
    expect(await json(await req(make(), "POST", `/api/jobs/${JOB.id}/retry`))).toMatchObject({
      job: { status: "queued" },
    });
    expect(await json(await req(make(), "POST", `/api/jobs/${JOB.id}/cancel`))).toMatchObject({
      job: { status: "cancelled" },
    });
    const r = await req(
      make({ jobs: { retry: fail(409, "job_not_retryable") } }),
      "POST",
      `/api/jobs/${JOB.id}/retry`,
    );
    expect(r.status).toBe(409);
    expect((await json(r)).error).toBe("job_not_retryable");
    const c = await req(
      make({ jobs: { cancel: fail(409, "job_not_cancellable") } }),
      "POST",
      `/api/jobs/${JOB.id}/cancel`,
    );
    expect(c.status).toBe(409);
    expect((await json(c)).error).toBe("job_not_cancellable");
  });
});
