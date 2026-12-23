import type { RowRule } from "@karta/job-types/row-rule";
import { VectorTile } from "@mapbox/vector-tile";
import { Hono } from "hono";
import { PbfReader } from "pbf";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import type { UserRole } from "../auth/roles.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { generateKey } from "../keys/key.js";
import { createLayerRegistry, type LayerRegistry } from "../registry/layers.js";
import { apiRoutes } from "../routes/api.js";
import { ogcRoutes } from "../routes/ogc.js";
import { unusedService } from "../testing/catalog.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileService } from "../tiles/cached.js";
import { createLiveTileEngine } from "../tiles/live.js";
import { createTileTokenService } from "../tiles/token.js";
import type { TileTokenService } from "../tiles/types.js";
import { createPermissionService, type PermissionService } from "./service.js";

const APP = "http://localhost:5173";
const TABLES = [
  "places",
  "to_cache",
  "to_publish",
  "to_public",
  "refused",
  "broken",
  "union_layer",
];

/** The user's own data: four points in one z5 tile, two of them in the West. */
const USER_TABLES = `
  create schema city;
  ${TABLES.map(
    (t) => `
    create table city.${t} (id integer primary key, region text, pop integer, geom geometry(Point, 4326) not null);
    insert into city.${t} values
      (1, 'West', 100, ST_SetSRID(ST_MakePoint(13.40, 52.50), 4326)),
      (2, 'West', 200, ST_SetSRID(ST_MakePoint(13.41, 52.51), 4326)),
      (3, 'East', 300, ST_SetSRID(ST_MakePoint(13.42, 52.52), 4326)),
      (4, null, 400, ST_SetSRID(ST_MakePoint(13.43, 52.53), 4326));`,
  ).join("\n")}
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

/** The z5 tile with the points (z, y, x as /ogc orders them). */
const TILE = "5/10/17";
const WEST: RowRule = { attr: "region", op: "eq", value: "West" };

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe.skipIf(!adminUrl)("permissions and row rules (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;
  let permissions: PermissionService;
  let tokens: TileTokenService;
  let app: Hono;
  let admin: CurrentUser;
  let viewer: CurrentUser;
  let readers: TestTeam;
  let analysts: TestTeam;
  let viewerKey: string;
  const ids: Record<string, string> = {};
  const slugs: Record<string, string> = {};

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    readers = await addTeam(testDb, "Readers");
    analysts = await addTeam(testDb, "Analysts");
    admin = await addPerson(testDb, "Ada", "admin");
    viewer = await addPerson(testDb, "Vic", "viewer", [readers]);
    const key = generateKey();
    viewerKey = key.key;
    await testDb.query(
      "superuser",
      `insert into karta.api_keys (name, kind, user_id, prefix, key_hash)
       values ('mine', 'personal', $1, $2, $3)`,
      [viewer.id, key.prefix, key.hash],
    );

    db = createDb(testDb.urlFor("karta_app"), "5s");
    const jobs = createJobService(db, fakeQueue());
    registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    permissions = createPermissionService(db);
    for (const table of TABLES) {
      const layer = await registry.registerTable({ schema: "city", table });
      ids[table] = layer.id;
      slugs[table] = layer.slug;
    }
    // The catalog is read fresh for each request: no NOTIFY needed here.
    const catalog = {
      current: () => loadCatalog(db),
      layerBySlug: async (slug: string) => (await loadCatalog(db)).layersBySlug.get(slug),
    };
    tokens = createTileTokenService({
      secret: "t".repeat(40),
      ttlSeconds: 300,
      apiKeys: async (hash) => (await loadCatalog(db)).apiKeysByHash.get(hash),
    });
    app = new Hono();
    app.route(
      "/api",
      apiRoutes({
        authHandler: async () => new Response(null),
        resolveUser: async (h) => (h.get("x-test-user") === "viewer" ? viewer : admin),
        publicAppUrl: APP,
        registry,
        uploads: unusedService(),
        jobs,
        tokens,
        styles: unusedService(),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: unusedService(),
        basemaps: unusedService(),
        apiKeys: unusedService(),
        users: unusedService(),
        teams: unusedService(),
        permissions,
      }),
    );
    app.route(
      "/ogc",
      ogcRoutes({
        catalog,
        tiles: createTileService(db, createLiveTileEngine(db)),
        tokens,
        baseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        bundledFonts: [],
      }),
    );
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const api = (method: string, url: string, body?: unknown, who = "admin") =>
    app.request(`/api${url}`, {
      method,
      headers: { "x-test-user": who, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const put = (table: string, teamId: string, rowFilter: unknown, more: object = {}) =>
    api("PUT", `/layers/${ids[table]}/permissions/${teamId}`, { rowFilter, ...more });

  /** The features of the test tile as the credential reads them; undefined on 404. */
  async function featureCount(table: string, credential: string): Promise<number | undefined> {
    const res = await app.request(
      `/ogc/collections/${slugs[table]}/tiles/WebMercatorQuad/${TILE}`,
      { headers: { Authorization: `Bearer ${credential}` } },
    );
    if (res.status === 404) return undefined;
    if (res.status === 204) return 0;
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    const tile = new VectorTile(new PbfReader(new Uint8Array(await res.arrayBuffer())));
    return tile.layers[slugs[table] ?? ""]?.length ?? 0;
  }

  const teamToken = async (...teams: string[]) =>
    (await tokens.issue({ sub: viewer.id, teams, admin: false })).token;
  const adminToken = async () =>
    (await tokens.issue({ sub: admin.id, teams: [], admin: true })).token;

  async function permissionRows(table: string) {
    const { rows } = await testDb.query(
      "superuser",
      `select t.name, p.row_filter from karta.permissions p join karta.teams t on t.id = p.team_id
       where p.layer_id = $1 and p.action = 'read' order by t.name`,
      [ids[table]],
    );
    return rows;
  }

  describe("the permission routes", () => {
    it("stores a rule, lists it in plain words, and says rules are allowed", async () => {
      const res = await put("places", readers.id, WEST);
      expect(res.status).toBe(200);
      const stored = await json(res);
      expectDocumented("putLayerPermission", 200, stored);
      expect(stored.permission).toMatchObject({
        teamId: readers.id,
        teamName: "Readers",
        layerId: ids.places,
        action: "read",
        rowFilter: WEST,
        rowFilterText: "region is “West”",
      });
      const list = await json(await api("GET", `/layers/${ids.places}/permissions`));
      expectDocumented("listLayerPermissions", 200, list);
      expect(list.rowRules).toEqual({ allowed: true, reason: null });
      expect(list.permissions).toHaveLength(1);
    });

    it("refuses invalid rules, unknown teams, and non-admins", async () => {
      const bad = await put("places", analysts.id, { attr: "gone", op: "eq", value: 1 });
      expect(bad.status).toBe(400);
      const body = await json(bad);
      expect(body.error).toBe("invalid_row_rule");
      expect(body.errors[0]).toMatchObject({ path: "attr" });

      expect((await put("places", "00000000-0000-4000-8000-000000000000", null)).status).toBe(404);
      const asViewer = await api(
        "PUT",
        `/layers/${ids.places}/permissions/${analysts.id}`,
        { rowFilter: null },
        "viewer",
      );
      expect(asViewer.status).toBe(403);
      expect(
        (await api("GET", `/layers/${ids.places}/permissions`, undefined, "viewer")).status,
      ).toBe(403);
    });

    it("refuses a rule on a cached, public or building layer, after locking it", async () => {
      const reason = async () => {
        const res = await put("refused", readers.id, WEST);
        expect(res.status).toBe(409);
        const body = await json(res);
        expect(body.error).toBe("row_rule_not_allowed");
        return body.reason;
      };
      await registry.update(ids.refused ?? "", { mode: "cached" }, null);
      expect(await reason()).toBe("not_live");
      await registry.update(ids.refused ?? "", { mode: "live", visibility: "public" }, null);
      expect(await reason()).toBe("public");
      await registry.update(ids.refused ?? "", { visibility: "private" }, null);
      await registry.publish(ids.refused ?? "", {}, null);
      expect(await reason()).toBe("build_active");
      const list = await json(await api("GET", `/layers/${ids.refused}/permissions`));
      expect(list.rowRules).toEqual({ allowed: false, reason: "build_active" });
      // Whole-layer read is still fine.
      expect((await put("refused", readers.id, null)).status).toBe(200);
      expect(await permissionRows("refused")).toEqual([{ name: "Readers", row_filter: null }]);
    });

    it("deletes a permission", async () => {
      await put("refused", analysts.id, null);
      const res = await api("DELETE", `/layers/${ids.refused}/permissions/${analysts.id}`);
      expect(res.status).toBe(204);
      expect((await permissionRows("refused")).map((r) => r.name)).toEqual(["Readers"]);
    });
  });

  describe("the tile path", () => {
    it("narrows a live tile by the rule for a team's token and a personal key", async () => {
      await put("places", readers.id, WEST);
      expect(await featureCount("places", await adminToken())).toBe(4);
      expect(await featureCount("places", await teamToken(readers.id))).toBe(2);
      expect(await featureCount("places", viewerKey)).toBe(2);
      // A team without a permission reads nothing; nor does anonymous.
      expect(await featureCount("places", await teamToken(analysts.id))).toBeUndefined();
    });

    it("never touches the tile cache with a rule, even for a cached layer", async () => {
      const snapshot = await loadCatalog(db);
      const layer = snapshot.layersById.get(ids.places ?? "");
      if (!layer) throw new Error("no layer");
      const service = createTileService(db, createLiveTileEngine(db));
      const [z, y, x] = TILE.split("/").map(Number) as [number, number, number];
      // As if cached: the rule still renders live and stores nothing.
      const tile = await service.tile(
        { ...layer, mode: "cached" },
        z,
        x,
        y,
        undefined,
        undefined,
        WEST,
      );
      expect(tile?.cache).toBeUndefined();
      const decoded = new VectorTile(new PbfReader(tile?.bytes ?? new Uint8Array()));
      expect(decoded.layers[layer.slug]?.length).toBe(2);
      // Published with a rule is refused outright.
      expect(
        await service.tile({ ...layer, mode: "published" }, z, x, y, undefined, undefined, WEST),
      ).toBeUndefined();
      const { rows } = await testDb.query(
        "superuser",
        "select count(*)::int as n from karta.tile_cache",
      );
      expect(rows[0].n).toBe(0);
    });

    it("compiles every operator into SQL that PostgreSQL runs", async () => {
      const layer = (await loadCatalog(db)).layersById.get(ids.places ?? "");
      if (!layer) throw new Error("no layer");
      const service = createTileService(db, createLiveTileEngine(db));
      const [z, y, x] = TILE.split("/").map(Number) as [number, number, number];
      const count = async (rule: RowRule) => {
        const tile = await service.tile(layer, z, x, y, undefined, undefined, rule);
        return (
          new VectorTile(new PbfReader(tile?.bytes ?? new Uint8Array())).layers[layer.slug]
            ?.length ?? 0
        );
      };
      const box = (w: number, s: number, e: number, n: number): RowRule => ({
        op: "intersects",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [w, s],
              [e, s],
              [e, n],
              [w, n],
              [w, s],
            ],
          ],
        },
      });
      expect(await count({ attr: "region", op: "in", values: ["West", "East"] })).toBe(3);
      // Null never matches not_in, ne or not.
      expect(await count({ attr: "region", op: "not_in", values: ["West"] })).toBe(1);
      expect(await count({ attr: "region", op: "ne", value: "West" })).toBe(1);
      expect(await count({ not: { attr: "region", op: "eq", value: "West" } })).toBe(1);
      expect(await count({ attr: "region", op: "contains", value: "eS" })).toBe(2);
      expect(await count({ attr: "pop", op: "le", value: 200 })).toBe(2);
      expect(await count({ attr: "pop", op: "in", values: [100, 400] })).toBe(2);
      expect(
        await count({
          any: [
            { attr: "pop", op: "ge", value: 400 },
            { attr: "region", op: "is_null" },
          ],
        }),
      ).toBe(1);
      expect(await count(box(13.395, 52.495, 13.415, 52.515))).toBe(2);
      expect(
        await count({
          all: [box(13.395, 52.495, 13.415, 52.515), { attr: "pop", op: "gt", value: 150 }],
        }),
      ).toBe(1);
    });

    it("fails closed when a stored rule no longer fits the layer", async () => {
      await put("broken", readers.id, { attr: "pop", op: "gt", value: 150 });
      expect(await featureCount("broken", await teamToken(readers.id))).toBe(3);
      // As if a re-ingest dropped the attribute the rule tests.
      await testDb.query(
        "superuser",
        `update karta.layers set attributes = (
           select jsonb_agg(a) from jsonb_array_elements(attributes) a where a->>'name' <> 'pop'
         ) where id = $1`,
        [ids.broken],
      );
      const attrs = (await loadCatalog(db)).layersById.get(ids.broken ?? "")?.attributes;
      expect(attrs?.some((a) => a.name === "pop")).toBe(false);
      expect(await featureCount("broken", await teamToken(readers.id))).toBeUndefined();
      expect(await featureCount("broken", viewerKey)).toBeUndefined();
    });

    it("issues asTeam tokens to admins only, for one layer as one team", async () => {
      const exchange = (body: unknown, who = "admin") => api("POST", "/tile-tokens", body, who);
      const res = await exchange({ asTeam: readers.id, layers: [ids.places] });
      expect(res.status).toBe(200);
      const issued = await json(res);
      expectDocumented("createTileToken", 200, issued);
      const { token } = issued;
      const verified = await tokens.verify(token);
      expect(verified).toMatchObject({
        ok: true,
        caller: {
          claims: { sub: admin.id, teams: [readers.id], admin: false, layers: [ids.places] },
        },
      });
      expect(await featureCount("places", token)).toBe(2);
      // Limited to that one layer.
      expect(await featureCount("to_cache", token)).toBeUndefined();

      const refused = async (body: unknown, who?: string) => {
        const r = await exchange(body, who);
        return `${r.status} ${(await json(r)).error}`;
      };
      expect(await refused({ asTeam: readers.id, layers: [ids.places] }, "viewer")).toBe(
        "403 admin_required",
      );
      expect(
        await refused({ asTeam: "00000000-0000-4000-8000-000000000000", layers: [ids.places] }),
      ).toBe("422 team_not_found");
      expect(await refused({ asTeam: readers.id })).toBe("400 invalid_body");
      expect(await refused({ asTeam: readers.id, layers: [ids.places, ids.to_cache] })).toBe(
        "400 invalid_body",
      );
    });
  });

  describe("several teams (D-166)", () => {
    const EAST: RowRule = { attr: "region", op: "eq", value: "East" };
    const uni = "union_layer";
    const access = async (user: CurrentUser) => {
      const layer = (await loadCatalog(db)).layersById.get(ids[uni] ?? "");
      if (!layer) throw new Error("no layer");
      return (await permissions.access(user, [layer])).get(layer.id);
    };

    it("reads the union of two rules, in any order; whole-layer read wins", async () => {
      await put(uni, readers.id, WEST);
      await put(uni, analysts.id, EAST);
      const both = await teamToken(readers.id, analysts.id);
      expect(await featureCount(uni, await teamToken(readers.id))).toBe(2);
      expect(await featureCount(uni, await teamToken(analysts.id))).toBe(1);
      expect(await featureCount(uni, both)).toBe(3);
      expect(await featureCount(uni, await teamToken(analysts.id, readers.id))).toBe(3);
      expect(await featureCount(uni, await teamToken())).toBeUndefined();
      await put(uni, analysts.id, null);
      expect(await featureCount(uni, both)).toBe(4);
      await put(uni, analysts.id, EAST);
    });

    it("gives a personal key its user's teams from the catalog", async () => {
      expect(await featureCount(uni, viewerKey)).toBe(2);
      const membership = [analysts.id, viewer.id];
      await testDb.query(
        "superuser",
        "insert into karta.team_members (team_id, user_id) values ($1, $2)",
        membership,
      );
      expect(await featureCount(uni, viewerKey)).toBe(3);
      await testDb.query(
        "superuser",
        "delete from karta.team_members where team_id = $1 and user_id = $2",
        membership,
      );
      expect(await featureCount(uni, viewerKey)).toBe(2);
    });

    it("keeps one team's access when another team's rule no longer fits", async () => {
      await testDb.query(
        "superuser",
        `update karta.permissions set row_filter = '{"attr":"gone","op":"eq","value":1}'
         where team_id = $1 and layer_id = $2`,
        [analysts.id, ids[uni]],
      );
      expect(await featureCount(uni, await teamToken(analysts.id))).toBeUndefined();
      expect(await featureCount(uni, await teamToken(readers.id, analysts.id))).toBe(2);
      await put(uni, analysts.id, EAST);
    });

    it("exports and edits only through the teams that grant it, and edits only with the role", async () => {
      const both = [readers, analysts];
      const as = (role: UserRole, teams: TestTeam[] = both): CurrentUser => ({
        ...viewer,
        role,
        isAdmin: role === "admin",
        teams,
      });
      expect(await access(as("editor"))).toMatchObject({
        read: "rows",
        export: false,
        write: false,
      });
      await put(uni, analysts.id, EAST, { export: true });
      // Write needs an uploaded layer through the API; the check itself does not.
      await testDb.query(
        "superuser",
        "insert into karta.permissions (team_id, layer_id, action) values ($1, $2, 'write')",
        [analysts.id, ids[uni]],
      );
      expect(await access(as("viewer"))).toMatchObject({
        read: "rows",
        export: true,
        write: false,
      });
      expect(await access(as("editor"))).toMatchObject({ read: "rows", export: true, write: true });
      expect(await access(as("publisher"))).toMatchObject({
        read: "rows",
        export: true,
        write: true,
      });
      expect(await access(as("editor", [readers]))).toMatchObject({
        read: "rows",
        export: false,
        write: false,
      });
      expect(await access(as("editor", []))).toBeUndefined();
      expect(await access(as("admin", []))).toMatchObject({
        read: "whole",
        export: true,
        write: true,
      });
    });

    it("gives a new read no export or write left from an earlier one (D-168)", async () => {
      await testDb.query(
        "superuser",
        "delete from karta.permissions where team_id = $1 and layer_id = $2 and action = 'read'",
        [analysts.id, ids[uni]],
      );
      const again = (await json(await put(uni, analysts.id, EAST))).permission;
      expect(again).toMatchObject({ export: false, write: false });
      // Absent on a read it has: as they were.
      await put(uni, analysts.id, EAST, { export: true });
      const kept = (await json(await put(uni, analysts.id, EAST))).permission;
      expect(kept).toMatchObject({ export: true, write: false });
    });

    it("drops export and write with a rule that is dropped", async () => {
      const res = await api("PATCH", `/layers/${ids[uni]}`, { mode: "cached", dropRowRules: true });
      expect(res.status).toBe(200);
      const { rows } = await testDb.query(
        "superuser",
        "select action from karta.permissions where layer_id = $1",
        [ids[uni]],
      );
      expect(rows).toEqual([]);
    });
  });

  describe("failing closed (D-086)", () => {
    it("refuses a switch to cached with rules, then drops them as asked", async () => {
      await put("to_cache", readers.id, WEST);
      await put("to_cache", analysts.id, { attr: "pop", op: "lt", value: 250 });
      const refused = await api("PATCH", `/layers/${ids.to_cache}`, { mode: "cached" });
      expect(refused.status).toBe(409);
      const body = await json(refused);
      expect(body.error).toBe("row_rules_present");
      expect(body.teams).toEqual([
        { id: analysts.id, name: "Analysts" },
        { id: readers.id, name: "Readers" },
      ]);
      expect((await json(await api("GET", `/layers/${ids.to_cache}`))).layer.mode).toBe("live");

      const stray = await api("PATCH", `/layers/${ids.to_cache}`, {
        mode: "cached",
        dropRowRules: true,
        wholeLayerRead: ["00000000-0000-4000-8000-000000000000"],
      });
      expect(stray.status).toBe(400);
      expect((await json(stray)).error).toBe("invalid_body");

      const ok = await api("PATCH", `/layers/${ids.to_cache}`, {
        mode: "cached",
        dropRowRules: true,
        wholeLayerRead: [readers.id],
      });
      expect(ok.status).toBe(200);
      const switched = await json(ok);
      expectDocumented("updateLayer", 200, switched);
      expect(switched.layer.mode).toBe("cached");
      // The Readers read whole; the Analysts lost access.
      expect(await permissionRows("to_cache")).toEqual([{ name: "Readers", row_filter: null }]);
      expect(await featureCount("to_cache", await teamToken(readers.id))).toBe(4);
      expect(await featureCount("to_cache", await teamToken(analysts.id))).toBeUndefined();

      // Back to live restores nothing; dropRowRules without rules is harmless.
      await api("PATCH", `/layers/${ids.to_cache}`, { mode: "live" });
      expect(await permissionRows("to_cache")).toEqual([{ name: "Readers", row_filter: null }]);
      const again = await api("PATCH", `/layers/${ids.to_cache}`, {
        mode: "cached",
        dropRowRules: true,
      });
      expect(again.status).toBe(200);
    });

    it("refuses publishing with rules, then drops them with the build's request", async () => {
      await put("to_publish", readers.id, WEST);
      const refused = await api("POST", `/layers/${ids.to_publish}/publish`, {});
      expect(refused.status).toBe(409);
      expect(await json(refused)).toMatchObject({
        error: "row_rules_present",
        teams: [{ id: readers.id, name: "Readers" }],
      });
      const jobs = async () =>
        (
          await testDb.query(
            "superuser",
            "select count(*)::int as n from karta.jobs where type = 'vector_tile_build' and layer_id = $1",
            [ids.to_publish],
          )
        ).rows[0].n;
      expect(await jobs()).toBe(0);
      const ok = await api("POST", `/layers/${ids.to_publish}/publish`, { dropRowRules: true });
      expect(ok.status).toBe(202);
      expectDocumented("publishLayer", 202, await json(ok));
      expect(await jobs()).toBe(1);
      expect(await permissionRows("to_publish")).toEqual([]);
    });

    it("refuses making a layer public with rules, then deletes them all", async () => {
      await put("to_public", readers.id, WEST);
      await put("to_public", analysts.id, null);
      const refused = await api("PATCH", `/layers/${ids.to_public}`, { visibility: "public" });
      expect(refused.status).toBe(409);
      expect((await json(refused)).teams).toEqual([{ id: readers.id, name: "Readers" }]);
      const ok = await api("PATCH", `/layers/${ids.to_public}`, {
        visibility: "public",
        dropRowRules: true,
        // Ignored: a public layer is read whole by everyone.
        wholeLayerRead: [readers.id],
      });
      expect(ok.status).toBe(200);
      expect(await permissionRows("to_public")).toEqual([{ name: "Analysts", row_filter: null }]);
    });
  });

  describe("non-admin reads of layers (D-085)", () => {
    it("lists only readable layers, with how much is read", async () => {
      const res = await api("GET", "/layers", undefined, "viewer");
      expect(res.status).toBe(200);
      const listed = await json(res);
      expectDocumented("listLayers", 200, listed);
      const layers: { id: string; access: string }[] = listed.layers;
      const byId = new Map(layers.map((l) => [l.id, l.access]));
      expect(byId.get(ids.places ?? "")).toBe("rows");
      expect(byId.get(ids.to_cache ?? "")).toBe("whole");
      expect(byId.get(ids.to_public ?? "")).toBe("whole"); // public
      expect(byId.has(ids.to_publish ?? "")).toBe(false); // its rule was dropped
      expect(byId.has(ids.broken ?? "")).toBe(false); // the rule no longer fits

      const all: { access: unknown }[] = (await json(await api("GET", "/layers"))).layers;
      expect(all).toHaveLength(TABLES.length);
      expect(all.every((l) => l.access === null)).toBe(true);
    });

    it("filters by permission first, then sorts, searches and pages (D-143)", async () => {
      type Row = { id: string; title: string; slug: string; visibility: string; kind: string };
      const list = async (query: string, who = "viewer") => {
        const res = await api("GET", `/layers?${query}`, undefined, who);
        expect(res.status, query).toBe(200);
        const body = await json(res);
        expectDocumented("listLayers", 200, body);
        return body as { layers: Row[]; total: number };
      };
      const readable = await list("");
      expect(readable.total).toBe(readable.layers.length);
      expect(readable.layers.some((l) => l.id === ids.to_publish)).toBe(false);
      // By title, A to Z, without limit: every match.
      const titles = readable.layers.map((l) => l.title.toLowerCase());
      expect(titles).toEqual([...titles].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
      const reversed = (await list("sort=-title")).layers.map((l) => l.id);
      expect(reversed).toEqual(readable.layers.map((l) => l.id).reverse());

      // A page counts only what the caller reads.
      const page = await list("limit=1&offset=1");
      expect(page.layers.map((l) => l.id)).toEqual([readable.layers[1]?.id]);
      expect(page.total).toBe(readable.total);
      expect((await list("limit=1", "admin")).total).toBe(TABLES.length);

      const slug = readable.layers[0]?.slug ?? "";
      const found = await list(`q=${encodeURIComponent(slug.toUpperCase())}`);
      expect(found.layers.map((l) => l.id)).toContain(readable.layers[0]?.id);
      expect((await list("q=%25")).total).toBe(
        readable.layers.filter((l) => l.title.includes("%") || l.slug.includes("%")).length,
      );

      const open = await list("visibility=public");
      expect(open.layers.map((l) => l.id)).toEqual([ids.to_public]);
      expect((await list("kind=raster")).total).toBe(0);
      expect((await list("kind=vector&source=postgis_table,upload")).total).toBe(readable.total);

      for (const bad of ["kind=line", "sort=revision", "limit=0", "mode=live,draft", "page=1"]) {
        const res = await api("GET", `/layers?${bad}`, undefined, "viewer");
        expect(res.status, bad).toBe(400);
        expect((await json(res)).error).toBe("invalid_query");
      }
    });

    it("answers 404 for an unreadable layer, as for an unknown one", async () => {
      const read = await api("GET", `/layers/${ids.places}`, undefined, "viewer");
      expect(read.status).toBe(200);
      const readable = await json(read);
      expectDocumented("getLayer", 200, readable);
      expect(readable.layer.access).toBe("rows");
      for (const path of [
        `/layers/${ids.to_publish}`,
        "/layers/00000000-0000-4000-8000-000000000000",
        "/layers/nope",
      ]) {
        const res = await api("GET", path, undefined, "viewer");
        expect(res.status).toBe(404);
        expect(await json(res)).toMatchObject({
          error: "layer_not_found",
          message: expect.any(String),
        });
      }
    });
  });
});
