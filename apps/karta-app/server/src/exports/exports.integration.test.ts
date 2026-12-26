/**
 * Exports through /api (D-097 to D-101): the export permission, the checks
 * on a request, the export row and the enqueued payload, ownership, cancel,
 * delete, download and the original upload. The job itself runs on the
 * worker; here the job row is moved on by hand.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import { DatabaseError } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDataService } from "../data/service.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createPermissionService } from "../permissions/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { apiRoutes } from "../routes/api.js";
import { unusedService } from "../testing/catalog.js";
import { type FakeQueue, type FakeStorage, fakeQueue, fakeStorage } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileTokenService } from "../tiles/token.js";
import { createExportService } from "./service.js";

const APP = "http://localhost:5173";
const WEST: RowRule = { attr: "region", op: "eq", value: "West" };

const USER_TABLES = `
  create schema city;
  ${["places", "open", "other", "ruled"]
    .map(
      (t) => `
    create table city.${t} (id integer primary key, region text, pop integer, geom geometry(Point, 4326) not null, seen timestamptz);
    insert into city.${t} values
      (1, 'West', 100, ST_SetSRID(ST_MakePoint(13.40, 52.50), 4326)),
      (2, 'West', 200, ST_SetSRID(ST_MakePoint(13.41, 52.51), 4326)),
      (3, 'East', 300, ST_SetSRID(ST_MakePoint(13.42, 52.52), 4326)),
      (4, null, 400, ST_SetSRID(ST_MakePoint(13.43, 52.53), 4326));
    analyze city.${t};`,
    )
    .join("\n")}
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe.skipIf(!adminUrl)("exports (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono;
  let queue: FakeQueue;
  let storage: FakeStorage;
  /** Every exact count runs into the statement timeout. */
  let slowCounts = false;
  const users: Record<string, CurrentUser> = {};
  const ids: Record<string, string> = {};
  let viewers: TestTeam;
  let surveyors: TestTeam;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    viewers = await addTeam(testDb, "Viewers");
    surveyors = await addTeam(testDb, "Surveyors");
    users.ada = await addPerson(testDb, "Ada", "admin");
    users.vic = await addPerson(testDb, "Vic", "viewer", [viewers]);
    users.val = await addPerson(testDb, "Val", "viewer", [viewers]);

    db = createDb(testDb.urlFor("karta_app"), "5s");
    queue = fakeQueue();
    storage = fakeStorage();
    const jobs = createJobService(db, queue);
    const registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    const permissions = createPermissionService(db);
    for (const table of ["places", "open", "other", "ruled"]) {
      ids[table] = (await registry.registerTable({ schema: "city", table })).id;
    }
    await registry.update(ids.open ?? "", { visibility: "public" }, null);
    const catalog = { current: () => loadCatalog(db) };
    const data = createDataService(db);
    const exports = createExportService({
      db,
      jobs,
      storage,
      data: {
        ...data,
        count: (q) =>
          slowCounts
            ? Promise.reject(
                Object.assign(new DatabaseError("timeout", 7, "error"), { code: "57014" }),
              )
            : data.count(q),
      },
      catalog,
      permissions,
      settings: { ttlHours: 168, maxFeatures: 1000, signedUrlTtlSeconds: 300 },
    });
    app = new Hono();
    app.route(
      "/api",
      apiRoutes({
        authHandler: async () => new Response(null),
        resolveUser: async (h) => users[h.get("x-test-user") ?? "ada"] ?? null,
        publicAppUrl: APP,
        registry,
        uploads: unusedService(),
        jobs,
        tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
        styles: unusedService(),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: unusedService(),
        basemaps: unusedService(),
        apiKeys: unusedService(),
        users: unusedService(),
        teams: unusedService(),
        permissions,
        catalog,
        data,
        exports,
      }),
    );
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const api = (method: string, url: string, body?: unknown, who = "ada") =>
    app.request(`/api${url}`, {
      method,
      headers: { "x-test-user": who, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const error = async (res: Response) => `${res.status} ${(await json(res)).error}`;
  const put = (table: string, rowFilter: unknown, exportAllowed?: boolean, team = viewers) =>
    api("PUT", `/layers/${ids[table]}/permissions/${team.id}`, {
      rowFilter,
      ...(exportAllowed === undefined ? {} : { export: exportAllowed }),
    });
  const sqlAs = (text: string, params?: unknown[]) => testDb.query("superuser", text, params);
  const finishAll = () =>
    sqlAs("update karta.jobs set status = 'succeeded', progress = 1 where type = 'export'");

  describe("the export permission (D-099)", () => {
    it("is set beside read, listed on its read row, and needs read", async () => {
      const res = await put("places", WEST, true);
      expect(res.status).toBe(200);
      expect((await json(res)).permission).toMatchObject({
        rowFilter: WEST,
        export: true,
      });
      // Absent leaves it as it is.
      expect((await json(await put("places", WEST))).permission.export).toBe(true);
      const list = await json(await api("GET", `/layers/${ids.places}/permissions`));
      expect(list.permissions).toHaveLength(1);
      expect(list.permissions[0]).toMatchObject({ export: true });

      expect((await json(await put("places", WEST, false))).permission.export).toBe(false);
      await put("places", WEST, true);
      const { rows } = await sqlAs(
        "select action from karta.permissions where layer_id = $1 order by action",
        [ids.places],
      );
      expect(rows.map((r) => r.action)).toEqual(["read", "export"]);

      // Removing read removes export.
      await put("other", null, true);
      expect((await api("DELETE", `/layers/${ids.other}/permissions/${viewers.id}`)).status).toBe(
        204,
      );
      const left = await sqlAs(
        "select count(*)::int as n from karta.permissions where layer_id = $1",
        [ids.other],
      );
      expect(left.rows[0].n).toBe(0);
    });

    it("goes with read when a switch to cached drops the row rule (D-086)", async () => {
      await put("ruled", WEST, true);
      const switched = await api("PATCH", `/layers/${ids.ruled}`, {
        mode: "cached",
        dropRowRules: true,
      });
      expect(switched.status).toBe(200);
      const { rows } = await sqlAs("select action from karta.permissions where layer_id = $1", [
        ids.ruled,
      ]);
      expect(rows).toEqual([]);

      // Kept with whole-layer read, export stays.
      await api("PATCH", `/layers/${ids.ruled}`, { mode: "live" });
      await put("ruled", WEST, true);
      await api("PATCH", `/layers/${ids.ruled}`, {
        mode: "cached",
        dropRowRules: true,
        wholeLayerRead: [viewers.id],
      });
      const kept = await sqlAs(
        "select action, row_filter from karta.permissions where layer_id = $1 order by action",
        [ids.ruled],
      );
      expect(kept.rows).toEqual([
        { action: "read", row_filter: null },
        { action: "export", row_filter: null },
      ]);
    });

    it("shows canExport in the layer JSON for the caller", async () => {
      const mine = await json(await api("GET", "/layers", undefined, "vic"));
      expectDocumented("listLayers", 200, mine);
      const byId = new Map(
        mine.layers.map((l: { id: string; access: string; canExport: boolean }) => [l.id, l]),
      );
      expect(byId.get(ids.places)).toMatchObject({ access: "rows", canExport: true });
      expect(byId.get(ids.open)).toMatchObject({ access: "whole", canExport: true });
      expect(byId.has(ids.other)).toBe(false);
      const one = await json(await api("GET", `/layers/${ids.places}`, undefined, "vic"));
      expect(one.layer.canExport).toBe(true);
      const asAdmin = await json(await api("GET", `/layers/${ids.other}`));
      expect(asAdmin.layer).toMatchObject({ access: null, canExport: true });

      await put("other", null);
      const readOnly = await json(await api("GET", `/layers/${ids.other}`, undefined, "vic"));
      expect(readOnly.layer).toMatchObject({ access: "whole", canExport: false });
    });
  });

  describe("estimate and create", () => {
    beforeEach(async () => {
      await sqlAs("update karta.jobs set status = 'cancelled' where type = 'export'");
      queue.enqueued.length = 0;
    });

    it("estimates under the read rule and the filters, and counts exactly", async () => {
      const whole = await json(
        await api("POST", `/layers/${ids.places}/exports/estimate`, {}, "ada"),
      );
      expect(whole).toEqual({ estimated: 4, limit: 1000, extraCrs: [] });
      expectDocumented("estimateExport", 200, whole);
      const res = await api(
        "POST",
        `/layers/${ids.places}/exports/estimate?exact=true`,
        { filter: { attr: "pop", op: "eq", value: 100 } },
        "vic",
      );
      expect(res.status).toBe(200);
      const body = await json(res);
      expectDocumented("estimateExport", 200, body);
      expect(body.exact).toBe(1);
      const ruled = await json(
        await api("POST", `/layers/${ids.places}/exports/estimate?exact=true`, {}, "vic"),
      );
      expect(ruled.exact).toBe(2);
    });

    it("gives no estimate under a row rule: it comes from every row's statistics (D-223)", async () => {
      const body = { filter: { attr: "region", op: "eq", value: "East" } };
      const url = `/layers/${ids.places}/exports/estimate`;
      expect(await json(await api("POST", url, body, "vic"))).toMatchObject({ estimated: null });
      expect((await json(await api("POST", url, body))).estimated).toEqual(expect.any(Number));

      slowCounts = true;
      try {
        const late = await api("POST", `${url}?exact=true`, body, "vic");
        expect(late.status).toBe(503);
        const answer = await json(late);
        expect(answer).toMatchObject({ error: "count_timed_out", estimated: null, limit: 1000 });
        expect(answer.message).not.toContain("estimate");
        const whole = await json(await api("POST", `${url}?exact=true`, body));
        expect(whole).toMatchObject({ error: "count_timed_out", estimated: expect.any(Number) });
      } finally {
        slowCounts = false;
      }
    });

    it("refuses what the caller cannot read or export", async () => {
      expect(
        await error(await api("POST", `/layers/${ids.other}/exports`, { format: "gpkg" }, "vic")),
      ).toBe("403 export_not_allowed");
      await api("DELETE", `/layers/${ids.other}/permissions/${viewers.id}`);
      expect(
        await error(await api("POST", `/layers/${ids.other}/exports`, { format: "gpkg" }, "vic")),
      ).toBe("404 layer_not_found");
      expect(
        await error(
          await api("POST", "/layers/00000000-0000-4000-8000-000000000000/exports", {
            format: "gpkg",
          }),
        ),
      ).toBe("404 layer_not_found");
    });

    it("validates the format, system, attributes and filters", async () => {
      const create = (body: unknown) => api("POST", `/layers/${ids.places}/exports`, body, "vic");
      expect(await error(await create({ format: "pdf" }))).toBe("400 invalid_body");
      expect(await error(await create({ format: "gpkg", crs: "4326" }))).toBe("400 invalid_crs");
      expect(await error(await create({ format: "gpkg", crs: "EPSG:999999" }))).toBe(
        "400 invalid_crs",
      );
      expect(await error(await create({ format: "gpkg", attributes: ["nope"] }))).toBe(
        "400 invalid_attributes",
      );
      expect(await error(await create({ format: "gpkg", attributes: ["geom"] }))).toBe(
        "400 invalid_attributes",
      );
      const misfit = await create({
        format: "gpkg",
        area: { bbox: [13, 52, 14, 53] },
        filter: { any: [{ attr: "pop", op: "eq", value: "x" }] },
      });
      expect(misfit.status).toBe(400);
      expect(await json(misfit)).toMatchObject({
        error: "invalid_filter",
        errors: [{ path: "any[0].value" }],
      });
      expect(await error(await create({ format: "gpkg", filter: "pop = 1" }))).toBe(
        "400 invalid_body",
      );
      expect(await error(await create({ format: "gpkg", area: { bbox: [13, 53, 14, 52] } }))).toBe(
        "400 invalid_filter",
      );
      expect(queue.enqueued).toHaveLength(0);
    });

    it("refuses constants PostgreSQL would refuse or a rule would round (D-163)", async () => {
      const post = (path: string, filter: string) =>
        app.request(`/api/layers/${ids.places}/${path}`, {
          method: "POST",
          headers: { "x-test-user": "vic", "content-type": "application/json" },
          body: `{"format":"gpkg","filter":${filter}}`,
        });
      const cases: [string, string][] = [
        ['{"attr":"region","op":"eq","value":"a\\u0000"}', "value"],
        ['{"not":{"attr":"region","op":"contains","value":"\\ud800"}}', "not.value"],
        ['{"all":[{"attr":"region","op":"in","values":["a","\\udc00"]}]}', "all[0].values[1]"],
        ['{"attr":"seen","op":"gt","value":"2024-01-01T10:00:00+16:00"}', "value"],
        ['{"attr":"seen","op":"gt","value":"2024-01-01T24:00:00Z"}', "value"],
        ['{"attr":"pop","op":"eq","value":9007199254740993}', "value"],
        ['{"any":[{"attr":"pop","op":"in","values":[1,9007199254740993]}]}', "any[0].values[1]"],
      ];
      for (const path of ["exports", "exports/estimate", "exports/estimate?exact=true"]) {
        for (const [filter, where] of cases) {
          const res = await post(path, filter);
          expect(res.status, `${path} ${filter}`).toBe(400);
          expect(await json(res)).toMatchObject({
            error: "invalid_filter",
            errors: [{ path: where }],
          });
        }
      }
      expect(queue.enqueued).toHaveLength(0);
      const exact = await post(
        "exports/estimate?exact=true",
        '{"attr":"pop","op":"lt","value":10000000000000000}',
      );
      expect(exact.status).toBe(200);
    });

    it("records the export and its job, and enqueues the rules", async () => {
      const area = { bbox: [13, 52, 14, 53] as const };
      const res = await api(
        "POST",
        `/layers/${ids.places}/exports`,
        {
          format: "geojson",
          crs: "EPSG:3857",
          area,
          filter: { attr: "region", op: "contains", value: "es" },
          attributes: ["pop", "region"],
        },
        "vic",
      );
      expect(res.status).toBe(202);
      const answer = await json(res);
      expectDocumented("createExport", 202, answer);
      const created = answer.export;
      const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
      expect(created).toMatchObject({
        layer: { id: ids.places, slug: "places" },
        format: "geojson",
        crs: "EPSG:4326", // forced for GeoJSON
        attributes: ["region", "pop"], // in the layer's order
        filename: `places-${today}.geojson`,
        status: "queued",
        progress: 0,
        size: null,
        featureCount: null,
        stale: false,
        downloadable: false,
        // Not built yet: the status says so, and nothing blocks a download.
        downloadBlocked: null,
        requestedBy: { id: users.vic?.id, name: "Vic" },
      });
      expect(created.filtersText).toContain("region");
      expect(queue.enqueued).toHaveLength(1);
      const [enqueued] = queue.enqueued;
      expect(enqueued?.task).toBe("export");
      expect(enqueued?.input).toEqual({
        job_id: created.jobId,
        export_id: created.id,
        rules: [WEST, created.filters],
      });
      expect(created.filters.all).toHaveLength(2);
      const { rows } = await sqlAs(
        `select e.storage_key, e.layer_revision, e.expires_at - e.created_at as ttl,
           j.type, j.layer_id, j.created_by
         from karta.exports e join karta.jobs j on j.id = e.job_id where e.id = $1`,
        [created.id],
      );
      expect(rows[0]).toMatchObject({
        storage_key: `exports/${created.id}/places-${today}.geojson`,
        layer_revision: "1",
        type: "export",
        layer_id: ids.places,
        created_by: users.vic?.id,
      });
      expect(rows[0].ttl).toEqual({ days: 7 });

      // A gpkg keeps the system asked for; an admin's export has no read rule.
      const gpkg = await json(
        await api("POST", `/layers/${ids.places}/exports`, { format: "gpkg", crs: "epsg:3857" }),
      );
      expect(gpkg.export).toMatchObject({ crs: "EPSG:3857", filters: null, attributes: null });
      expect(queue.enqueued[1]?.input.rules).toEqual([]);
    });

    it("allows three unfinished exports per user", async () => {
      for (let i = 0; i < 3; i++) {
        const res = await api("POST", `/layers/${ids.open}/exports`, { format: "csv" }, "val");
        expect(res.status).toBe(202);
      }
      expect(
        await error(await api("POST", `/layers/${ids.open}/exports`, { format: "csv" }, "val")),
      ).toBe("409 too_many_exports");
      // Others are not counted against Val.
      expect(
        (await api("POST", `/layers/${ids.open}/exports`, { format: "csv" }, "vic")).status,
      ).toBe(202);
    });
  });

  describe("my exports, cancel, delete and download", () => {
    let exportId: string;

    beforeAll(async () => {
      await sqlAs("update karta.jobs set status = 'cancelled' where type = 'export'");
      const res = await api("POST", `/layers/${ids.places}/exports`, { format: "gpkg" }, "vic");
      exportId = (await json(res)).export.id;
    });

    it("lists one's own, and everyone's for admins with the requester", async () => {
      const listed = await json(await api("GET", "/exports", undefined, "vic"));
      expectDocumented("listExports", 200, listed);
      const mine = listed.exports;
      expect(mine.length).toBeGreaterThan(0);
      expect(
        mine.every((e: { requestedBy: { name: string } }) => e.requestedBy.name === "Vic"),
      ).toBe(true);
      expect(mine[0].id).toBe(exportId);
      // ?all=true is for admins only; others still get their own.
      const notAll = (await json(await api("GET", "/exports?all=true", undefined, "vic"))).exports;
      expect(notAll).toHaveLength(mine.length);
      const everyone = await json(await api("GET", "/exports?all=true"));
      expectDocumented("listExports", 200, everyone);
      const all = everyone.exports;
      const names = new Set(all.map((e: { requestedBy: { name: string } }) => e.requestedBy.name));
      expect(names).toEqual(new Set(["Ada", "Vic", "Val"]));
      const adminsOwn = (await json(await api("GET", "/exports"))).exports;
      expect(
        adminsOwn.every((e: { requestedBy: { name: string } }) => e.requestedBy.name === "Ada"),
      ).toBe(true);
    });

    it("pages, sorts, filters and searches the list (D-143)", async () => {
      type Row = {
        id: string;
        filename: string;
        format: string;
        status: string;
        layer: { title: string } | null;
      };
      const list = async (query: string) => {
        const res = await api("GET", `/exports?all=true&limit=200&${query}`);
        expect(res.status, query).toBe(200);
        const body = await json(res);
        expectDocumented("listExports", 200, body);
        return body as { exports: Row[]; total: number };
      };
      const everyone = await list("");
      expect(everyone.total).toBe(everyone.exports.length);
      expect(everyone.total).toBeGreaterThan(1);

      const first = await json(await api("GET", "/exports?all=true&limit=1&offset=1"));
      expect(first.exports).toHaveLength(1);
      expect(first.exports[0].id).toBe(everyone.exports[1]?.id);
      expect(first.total).toBe(everyone.total);

      const up = (await list("sort=filename")).exports.map((e) => e.filename);
      const down = (await list("sort=-filename")).exports.map((e) => e.filename);
      expect(up).toEqual([...up].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
      expect(down).toEqual([...up].reverse());

      const gpkg = await list("format=gpkg");
      expect(gpkg.total).toBe(everyone.exports.filter((e) => e.format === "gpkg").length);
      expect(gpkg.exports.every((e) => e.format === "gpkg")).toBe(true);

      const ended = await list("status=cancelled,failed");
      expect(ended.exports.every((e) => ["cancelled", "failed"].includes(e.status))).toBe(true);
      expect(ended.total).toBe(
        everyone.exports.filter((e) => ["cancelled", "failed"].includes(e.status)).length,
      );

      const title = everyone.exports.find((e) => e.layer)?.layer?.title ?? "";
      const byTitle = await list(`q=${encodeURIComponent(title.toUpperCase())}`);
      expect(byTitle.total).toBeGreaterThan(0);
      expect(
        byTitle.exports.every(
          (e) =>
            e.layer?.title.toLowerCase().includes(title.toLowerCase()) ||
            e.filename.toLowerCase().includes(title.toLowerCase()),
        ),
      ).toBe(true);

      for (const bad of ["format=nope", "all=yes", "sort=layer", "status=done", "page=2"]) {
        const res = await api("GET", `/exports?${bad}`);
        expect(res.status, bad).toBe(400);
        expect((await json(res)).error).toBe("invalid_query");
      }
    });

    it("hides another user's export", async () => {
      expect(await error(await api("GET", `/exports/${exportId}`, undefined, "val"))).toBe(
        "404 export_not_found",
      );
      expect(await error(await api("POST", `/exports/${exportId}/cancel`, undefined, "val"))).toBe(
        "404 export_not_found",
      );
      expect(await error(await api("GET", `/exports/${exportId}/download`, undefined, "val"))).toBe(
        "404 export_not_found",
      );
      expect((await api("GET", `/exports/${exportId}`)).status).toBe(200);
    });

    it("downloads a finished export through a signed URL that names the file", async () => {
      expect(await error(await api("GET", `/exports/${exportId}/download`, undefined, "vic"))).toBe(
        "409 export_not_ready",
      );
      await finishAll();
      const read = await json(await api("GET", `/exports/${exportId}`, undefined, "vic"));
      expectDocumented("getExport", 200, read);
      const got = read.export;
      expect(got).toMatchObject({
        status: "succeeded",
        progress: 1,
        downloadable: true,
        downloadBlocked: null,
      });
      const res = await api("GET", `/exports/${exportId}/download`, undefined, "vic");
      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("location")).toBe(
        `https://storage.test/${storage.presigned.at(-1)?.key}?get`,
      );
      expect(storage.presigned.at(-1)).toEqual({
        kind: "get",
        key: `exports/${exportId}/${got.filename}`,
        options: { expiresIn: 300, filename: got.filename },
      });
    });

    it("marks an export stale when the layer's data changed", async () => {
      await sqlAs("update karta.layers set revision = revision + 1 where id = $1", [ids.places]);
      const got = (await json(await api("GET", `/exports/${exportId}`, undefined, "vic"))).export;
      expect(got.stale).toBe(true);
    });

    it("refuses the download once the team may no longer export", async () => {
      await put("places", WEST, false);
      expect(await error(await api("GET", `/exports/${exportId}/download`, undefined, "vic"))).toBe(
        "403 export_not_allowed",
      );
      const got = (await json(await api("GET", `/exports/${exportId}`, undefined, "vic"))).export;
      expect(got).toMatchObject({ downloadable: false, downloadBlocked: "not_allowed" });
      await put("places", WEST, true);
      expect((await api("GET", `/exports/${exportId}/download`, undefined, "vic")).status).toBe(
        302,
      );
    });

    it("tells nothing of a layer that closed to them since (D-223)", async () => {
      const before = (await json(await api("GET", `/exports/${exportId}`, undefined, "vic")))
        .export;
      const { slug, title } = before.layer;
      expect(before.stale).toBe(true);
      const search = async (q: string, who?: string) =>
        json(
          await api(
            "GET",
            `/exports?all=true&limit=200&q=${encodeURIComponent(q)}`,
            undefined,
            who,
          ),
        );
      const found = (list: { exports: { id: string }[] }) => list.exports.map((e) => e.id);
      expect(found(await search(title, "vic"))).toContain(exportId);

      const { rows: had } = await sqlAs(
        "delete from karta.permissions where layer_id = $1 returning *",
        [ids.places],
      );
      try {
        const res = await json(await api("GET", `/exports/${exportId}`, undefined, "vic"));
        expectDocumented("getExport", 200, res);
        const got = res.export;
        expect(got).toMatchObject({
          layer: null,
          stale: false,
          downloadable: false,
          // The same as for a deleted layer: which of the two it is stays untold.
          downloadBlocked: "layer_unavailable",
        });
        expect(got.filename).toMatch(/^export-\d{8}\.gpkg$/);
        const listed = await json(await api("GET", "/exports?limit=200", undefined, "vic"));
        expect(listed.exports.find((e: { id: string }) => e.id === exportId)).toEqual(got);
        for (const q of [title, slug]) {
          const mine = await search(q, "vic");
          expect(found(mine)).not.toContain(exportId);
          expect(mine.total).toBe(mine.exports.length);
          // An admin finds it still.
          expect(found(await search(q))).toContain(exportId);
        }
        // They find it by the name they see.
        expect(found(await search("export-", "vic"))).toContain(exportId);
      } finally {
        for (const row of had) {
          await sqlAs(
            "insert into karta.permissions select * from jsonb_populate_record(null::karta.permissions, $1)",
            [JSON.stringify(row)],
          );
        }
      }
      const after = (await json(await api("GET", `/exports/${exportId}`, undefined, "vic"))).export;
      expect(after).toEqual(before);
    });

    it("refuses the download under another access rule than the export's (D-113)", async () => {
      const exportAs = async (who: string) => {
        await finishAll();
        const res = await api("POST", `/layers/${ids.ruled}/exports`, { format: "csv" }, who);
        expect(res.status).toBe(202);
        const created = (await json(res)).export;
        await finishAll();
        return created.id as string;
      };
      const download = (id: string) => api("GET", `/exports/${id}/download`, undefined, "vic");
      const got = async (id: string) =>
        (await json(await api("GET", `/exports/${id}`, undefined, "vic"))).export;
      const downloadable = async (id: string) => (await got(id)).downloadable;

      // Rules need live mode; an earlier test left the layer cached.
      expect((await api("PATCH", `/layers/${ids.ruled}`, { mode: "live" })).status).toBe(200);
      const rule = async (rowFilter: unknown) =>
        expect((await put("ruled", rowFilter, true)).status).toBe(200);

      // Made under WEST: the rule is stored apart from the (absent) filters.
      await rule(WEST);
      const underWest = await exportAs("vic");
      const { rows } = await sqlAs("select access_rule, filters from karta.exports where id = $1", [
        underWest,
      ]);
      expect(rows[0]).toEqual({ access_rule: WEST, filters: null });
      expect((await download(underWest)).status).toBe(302);
      expect(await downloadable(underWest)).toBe(true);

      // Narrowed.
      await rule({ all: [WEST, { attr: "pop", op: "ge", value: 150 }] });
      const narrowed = await download(underWest);
      expect(narrowed.status).toBe(410);
      expect(await json(narrowed)).toMatchObject({
        error: "export_rights_changed",
        message: expect.stringContaining("Export it again"),
      });
      expect(await got(underWest)).toMatchObject({
        downloadable: false,
        downloadBlocked: "access_changed",
      });
      // An admin reads the layer whole, so the narrower file is still theirs to fetch.
      expect((await api("GET", `/exports/${underWest}/download`)).status).toBe(302);

      // Widened: everything in the file is still theirs to read (D-166).
      await rule({ any: [WEST, { attr: "region", op: "eq", value: "East" }] });
      expect((await download(underWest)).status).toBe(302);
      expect(await downloadable(underWest)).toBe(true);
      await rule({ attr: "region", op: "eq", value: "East" });
      expect(await error(await download(underWest))).toBe("410 export_rights_changed");

      // The same rule again, keys in another order: allowed.
      await rule({ value: "West", op: "eq", attr: "region" });
      expect((await download(underWest)).status).toBe(302);
      expect(await downloadable(underWest)).toBe(true);

      // The rule removed: they may export the whole layer now.
      await rule(null);
      expect((await download(underWest)).status).toBe(302);

      // The other way round: made with no rule, then a rule is given.
      const whole = await exportAs("vic");
      const stored = await sqlAs("select access_rule from karta.exports where id = $1", [whole]);
      expect(stored.rows[0].access_rule).toBeNull();
      expect((await download(whole)).status).toBe(302);
      await rule(WEST);
      expect(await error(await download(whole))).toBe("410 export_rights_changed");
      expect(await downloadable(whole)).toBe(false);
      expect((await download(underWest)).status).toBe(302);

      // A row from before the column (null) reads as "whole layer".
      await sqlAs("update karta.exports set access_rule = null where id = $1", [underWest]);
      expect(await error(await download(underWest))).toBe("410 export_rights_changed");
      await rule(null);
      expect((await download(underWest)).status).toBe(302);
    });

    it("follows the teams that may export, not all that may read (D-166)", async () => {
      const EAST: RowRule = { attr: "region", op: "eq", value: "East" };
      const vic = users.vic as CurrentUser;
      const exact = async () =>
        (
          await json(
            await api("POST", `/layers/${ids.ruled}/exports/estimate?exact=true`, {}, "vic"),
          )
        ).exact;
      const exported = async () => {
        await finishAll();
        const res = await api("POST", `/layers/${ids.ruled}/exports`, { format: "csv" }, "vic");
        expect(res.status).toBe(202);
        const { id } = (await json(res)).export;
        await finishAll();
        const { rows } = await sqlAs(
          `select e.access_rule, j.payload->'rules' as rules
           from karta.exports e join karta.jobs j on j.id = e.job_id where e.id = $1`,
          [id],
        );
        return { id: id as string, rule: rows[0].access_rule, rules: rows[0].rules };
      };
      const download = async (id: string) =>
        (await api("GET", `/exports/${id}/download`, undefined, "vic")).status;
      try {
        await put("ruled", WEST, true);
        const alone = await exact();
        const early = await exported();
        expect(early.rule).toEqual(WEST);

        // A second team that reads everything but may not export: nothing more leaves.
        vic.teams = [viewers, surveyors];
        await put("ruled", null, false, surveyors);
        const read = await json(await api("GET", `/layers/${ids.ruled}`, undefined, "vic"));
        expect(read.layer).toMatchObject({ access: "whole", canExport: true });
        expect(await exact()).toBe(alone);
        expect((await exported()).rule).toEqual(WEST);
        // It added nothing to export, so an earlier file is still theirs.
        expect(await download(early.id)).toBe(302);

        // Now it exports the East too: the union, and the earlier file is part of it.
        await put("ruled", EAST, true, surveyors);
        const both = await exported();
        expect(both.rule.any).toHaveLength(2);
        expect(both.rule.any).toEqual(expect.arrayContaining([WEST, EAST]));
        expect(both.rules).toEqual([both.rule]);
        expect(await exact()).toBeGreaterThan(alone);
        expect(await download(both.id)).toBe(302);
        expect(await download(early.id)).toBe(302);
        // The union's file needs both teams.
        vic.teams = [surveyors];
        expect(await download(both.id)).toBe(410);
        expect(await download(early.id)).toBe(410);

        // The order of teams never matters.
        vic.teams = [surveyors, viewers];
        expect(await download(both.id)).toBe(302);
        expect((await exported()).rule).toEqual(both.rule);

        // The same rule twice is one rule.
        await put("ruled", WEST, true, surveyors);
        expect((await exported()).rule).toEqual(WEST);
        expect(await download(early.id)).toBe(302);

        // Out of the teams, everything ends at once.
        vic.teams = [];
        expect(await download(early.id)).toBe(403);
        expect(
          await error(await api("POST", `/layers/${ids.ruled}/exports`, { format: "csv" }, "vic")),
        ).toBe("404 layer_not_found");
      } finally {
        vic.teams = [viewers];
        await api("DELETE", `/layers/${ids.ruled}/permissions/${surveyors.id}`);
      }
    });

    it("cancels an unfinished export, once", async () => {
      const created = (
        await json(await api("POST", `/layers/${ids.places}/exports`, { format: "kml" }, "vic"))
      ).export;
      const res = await api("POST", `/exports/${created.id}/cancel`, undefined, "vic");
      expect(res.status).toBe(200);
      const cancelled = await json(res);
      expectDocumented("cancelExport", 200, cancelled);
      expect(cancelled.export.status).toBe("cancelled");
      expect(
        await error(await api("POST", `/exports/${created.id}/cancel`, undefined, "vic")),
      ).toBe("409 export_not_cancellable");
      expect(queue.cancelled.length).toBeGreaterThan(0);
    });

    it("expires: 410 on download, hidden from the list", async () => {
      await sqlAs(
        "update karta.exports set expires_at = now() - interval '1 minute' where id = $1",
        [exportId],
      );
      expect(await error(await api("GET", `/exports/${exportId}/download`, undefined, "vic"))).toBe(
        "410 export_expired",
      );
      expect(await error(await api("GET", `/exports/${exportId}`, undefined, "vic"))).toBe(
        "404 export_not_found",
      );
      const mine = (await json(await api("GET", "/exports", undefined, "vic"))).exports;
      expect(mine.some((e: { id: string }) => e.id === exportId)).toBe(false);
    });

    it("deletes by expiring the row now; cleanup removes the file and the row", async () => {
      const created = (
        await json(await api("POST", `/layers/${ids.places}/exports`, { format: "csv" }, "vic"))
      ).export;
      const before = queue.cancelled.length;
      expect((await api("DELETE", `/exports/${created.id}`, undefined, "vic")).status).toBe(204);
      // The unfinished job was cancelled too.
      expect(queue.cancelled.length).toBe(before + 1);
      const { rows } = await sqlAs(
        "select expires_at <= now() as expired, j.status from karta.exports e join karta.jobs j on j.id = e.job_id where e.id = $1",
        [created.id],
      );
      expect(rows[0]).toEqual({ expired: true, status: "cancelled" });
      expect(
        await error(await api("GET", `/exports/${created.id}/download`, undefined, "vic")),
      ).toBe("410 export_expired");
      expect(await error(await api("DELETE", `/exports/${created.id}`, undefined, "vic"))).toBe(
        "404 export_not_found",
      );
    });

    it("says that who asked is gone, to the admin who still sees the export", async () => {
      await finishAll();
      const created = (
        await json(await api("POST", `/layers/${ids.open}/exports`, { format: "csv" }, "vic"))
      ).export;
      await finishAll();
      await sqlAs("update karta.exports set requested_by = null where id = $1", [created.id]);
      const res = await json(await api("GET", `/exports/${created.id}`));
      expectDocumented("getExport", 200, res);
      expect(res.export).toMatchObject({
        status: "succeeded",
        requestedBy: null,
        downloadable: false,
        downloadBlocked: "requester_gone",
      });
    });

    it("ends downloads when the layer is deleted", async () => {
      await finishAll();
      const created = (
        await json(await api("POST", `/layers/${ids.open}/exports`, { format: "csv" }, "vic"))
      ).export;
      await finishAll();
      expect((await api("GET", `/exports/${created.id}/download`, undefined, "vic")).status).toBe(
        302,
      );
      await sqlAs("update karta.exports set layer_id = null where id = $1", [created.id]);
      const got = (await json(await api("GET", `/exports/${created.id}`, undefined, "vic"))).export;
      expect(got).toMatchObject({
        layer: null,
        downloadable: false,
        downloadBlocked: "layer_unavailable",
      });
      expect((await api("GET", `/exports/${created.id}/download`, undefined, "vic")).status).toBe(
        404,
      );
    });

    it("refuses retrying an export job", async () => {
      const { rows } = await sqlAs("select job_id from karta.exports where id = $1", [exportId]);
      await sqlAs("update karta.jobs set status = 'failed' where id = $1", [rows[0].job_id]);
      expect(await error(await api("POST", `/jobs/${rows[0].job_id}/retry`))).toBe(
        "409 job_not_retryable",
      );
    });
  });

  describe("the original upload (D-101)", () => {
    it("redirects admins to the original file, under its own name", async () => {
      const upload = await sqlAs(
        `insert into karta.uploads (storage_key, filename, size, content_type, status)
         values ('uploads/u1/places.gpkg', 'Places (2024).gpkg', 10, 'application/geopackage+sqlite3', 'done')
         returning id`,
      );
      await sqlAs("update karta.layers set source_type = 'upload', upload_id = $1 where id = $2", [
        upload.rows[0].id,
        ids.other,
      ]);
      const url = `/layers/${ids.other}/upload/download`;
      expect(await error(await api("GET", url))).toBe("404 original_file_not_found");
      storage.objects.set("uploads/u1/places.gpkg", 10);
      const res = await api("GET", url);
      expect(res.status).toBe(302);
      expect(storage.presigned.at(-1)).toEqual({
        kind: "get",
        key: "uploads/u1/places.gpkg",
        options: { expiresIn: 300, filename: "Places (2024).gpkg" },
      });
      expect(await error(await api("GET", url, undefined, "vic"))).toBe("404 layer_not_found");
      expect(await error(await api("GET", `/layers/${ids.places}/upload/download`))).toBe(
        "404 original_file_not_found",
      );
    });
  });
});
