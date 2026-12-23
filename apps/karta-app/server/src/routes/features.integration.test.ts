/**
 * OGC API Features and the item API end to end (D-087 to D-090): the routes
 * over the real data service, catalog, tokens and permissions, on PostGIS.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuditService, createAuditService } from "../audit/service.js";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDataService } from "../data/service.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { generateKey } from "../keys/key.js";
import { fixedWindowLimiter } from "../net/rate-limit.js";
import { createPermissionService } from "../permissions/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { noBundledGlyphs, unusedService } from "../testing/catalog.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileService } from "../tiles/cached.js";
import { createLiveTileEngine } from "../tiles/live.js";
import { createTileTokenService } from "../tiles/token.js";
import type { TileTokenService } from "../tiles/types.js";
import { apiRoutes } from "./api.js";
import { ogcRoutes } from "./ogc.js";
import { pubRoutes } from "./pub.js";

const APP = "http://localhost:5173";
const OGC = `${APP}/ogc`;
const EPSG3857 = "http://www.opengis.net/def/crs/EPSG/0/3857";

/**
 * The user's data: 25 points in Berlin (ids 1..25), every fifth in the East;
 * a table without a primary key but with a unique code; a public copy.
 */
const USER_TABLES = `
  create schema city;
  create table city.places (
    id integer primary key,
    code text not null unique,
    name text,
    region text,
    seen date,
    geom geometry(Point, 4326)
  );
  insert into city.places
    select i, 'P' || lpad(i::text, 3, '0'), 'Place ' || i,
      case when i % 5 = 0 then 'East' else 'West' end,
      date '2024-01-01' + i,
      ST_SetSRID(ST_MakePoint(13.4 + i * 0.001, 52.5 + i * 0.001), 4326)
    from generate_series(1, 25) i;
  create table city.nokey (code text primary key, name text, geom geometry(Point, 4326));
  insert into city.nokey values ('a', 'Alpha', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326)),
    ('b', 'Beta', ST_SetSRID(ST_MakePoint(13.5, 52.6), 4326));
  create table city.numkey (id numeric primary key, name text, geom geometry(Point, 4326));
  insert into city.numkey
    select i, 'N' || i, ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326) from generate_series(1, 5) i;
  create table city.open (id integer primary key, name text, geom geometry(Point, 4326));
  insert into city.open values (1, 'Open', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326));
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
  analyze city.places;
`;

const EAST: RowRule = { attr: "region", op: "eq", value: "East" };

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

interface Link {
  href: string;
  rel: string;
}
const link = (links: Link[], rel: string) => links.find((l) => l.rel === rel)?.href;

describe.skipIf(!adminUrl)("OGC API Features and the item API (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let tokens: TileTokenService;
  let audit: AuditService;
  let app: Hono;
  let admin: CurrentUser;
  let viewer: CurrentUser;
  let adminRole: string;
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
    const roles = await testDb.query(
      "superuser",
      `select (select id from karta.roles where is_admin order by created_at limit 1) as admin,
         (select id from karta.roles where name = 'Viewer') as viewer`,
    );
    adminRole = roles.rows[0].admin;
    const viewerRole: string = roles.rows[0].viewer;
    const users = await testDb.query(
      "superuser",
      `insert into karta.users (name, email, role_id) values
         ('Ada', 'ada@example.test', $1), ('Vic', 'vic@example.test', $2)
       returning id`,
      [adminRole, viewerRole],
    );
    admin = {
      id: users.rows[0].id,
      email: "ada@example.test",
      name: "Ada",
      roleId: adminRole,
      roleName: "Admin",
      isAdmin: true,
    };
    viewer = {
      id: users.rows[1].id,
      email: "vic@example.test",
      name: "Vic",
      roleId: viewerRole,
      roleName: "Viewer",
      isAdmin: false,
    };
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
    const registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    const permissions = createPermissionService(db);
    for (const table of ["places", "nokey", "numkey", "open"]) {
      const layer = await registry.registerTable({
        schema: "city",
        table,
      });
      ids[table] = layer.id;
      slugs[table] = layer.slug;
    }
    await registry.update(ids.open ?? "", { visibility: "public" });
    // The viewer reads the East of places only.
    await permissions.put(ids.places ?? "", viewerRole, EAST);
    // A public map holding the private places layer.
    const map = await testDb.query(
      "superuser",
      "insert into karta.maps (slug, title, visibility) values ('city-map', 'City', 'public') returning id",
    );
    await testDb.query(
      "superuser",
      "insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0)",
      [map.rows[0].id, ids.places],
    );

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
    const data = createDataService(db);
    audit = createAuditService(db);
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
        roles: unusedService(),
        permissions,
        catalog,
        data,
        audit,
      }),
    );
    app.route(
      "/ogc",
      ogcRoutes({
        catalog,
        tiles: createTileService(db, createLiveTileEngine(db)),
        tokens,
        baseUrl: OGC,
        pubBaseUrl: `${APP}/pub`,
        bundledFonts: [],
        features: { data, maxLimit: 10_000 },
      }),
    );
    app.route(
      "/pub",
      pubRoutes({
        catalog: { listening: true, current: () => loadCatalog(db) },
        tokens,
        basemapStyles: { get: async () => undefined },
        ogcBaseUrl: OGC,
        pubBaseUrl: `${APP}/pub`,
        glyphs: noBundledGlyphs,
        storage: unusedService(),
        search: {
          data,
          limits: {
            features: fixedWindowLimiter({ limit: 1000, windowMs: 60_000 }),
            places: fixedWindowLimiter({ limit: 1000, windowMs: 60_000 }),
          },
        },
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

  /** Relative to /ogc, or a full link from a response. */
  const ogc = (path: string, headers: Record<string, string> = {}) =>
    app.request(path.startsWith("http") ? path.slice(APP.length) : `/ogc${path}`, { headers });

  const adminToken = async () =>
    (await tokens.issue({ sub: admin.id, role: adminRole, admin: true })).token;
  const viewerToken = async () =>
    (await tokens.issue({ sub: viewer.id, role: viewer.roleId, admin: false })).token;

  /** Follows `next` to the end; the ids of every feature, in order. */
  async function allIds(first: string, headers: Record<string, string> = {}): Promise<unknown[]> {
    const seen: unknown[] = [];
    let url: string | undefined = first;
    for (let pages = 0; url && pages < 50; pages++) {
      const res = await ogc(url, headers);
      expect(res.status, url).toBe(200);
      const body = await json(res);
      seen.push(...body.features.map((f: { id: unknown }) => f.id));
      url = link(body.links, "next");
    }
    return seen;
  }

  describe("access", () => {
    it("reads a private layer with a tile token, and pages to the end with next", async () => {
      const bearer = { Authorization: `Bearer ${await adminToken()}` };
      const seen = await allIds(`/collections/${slugs.places}/items?limit=7`, bearer);
      expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    });

    it("narrows by the role's row rule, through a token and an API key; admins read all", async () => {
      const east = Array.from({ length: 5 }, (_, i) => (i + 1) * 5);
      const token = await viewerToken();
      expect(
        await allIds(`/collections/${slugs.places}/items?limit=2`, {
          Authorization: `Bearer ${token}`,
        }),
      ).toEqual(east);
      // A key in the query is carried into the next link.
      expect(
        await allIds(`/collections/${slugs.places}/items?limit=2&api_key=${viewerKey}`),
      ).toEqual(east);
      const outside = await ogc(`/collections/${slugs.places}/items/1?token=${token}`);
      expect(outside.status).toBe(404);
      expect((await ogc(`/collections/${slugs.places}/items/5?token=${token}`)).status).toBe(200);
    });

    it("reads the whole layer through a public map, publicly cached", async () => {
      const res = await ogc(`/collections/${slugs.places}/items?map=city-map&limit=100`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, no-cache");
      expect((await json(res)).numberReturned).toBe(25);
    });

    it("answers 404 without access, for unknown layers and missing features", async () => {
      expect((await ogc(`/collections/${slugs.places}/items`)).status).toBe(404);
      expect((await ogc("/collections/nope/items")).status).toBe(404);
      const bearer = { Authorization: `Bearer ${await adminToken()}` };
      expect((await ogc(`/collections/${slugs.places}/items/999`, bearer)).status).toBe(404);
      expect((await ogc(`/collections/${slugs.places}/items/x`, bearer)).status).toBe(404);
    });
  });

  describe("features", () => {
    it("serves one feature with links, and the public layer to anyone", async () => {
      const res = await ogc(`/collections/${slugs.open}/items/1`);
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body).toMatchObject({
        type: "Feature",
        id: 1,
        geometry: { type: "Point", coordinates: [13.4, 52.5] },
        properties: { name: "Open" },
      });
      expect(link(body.links, "self")).toBe(`${OGC}/collections/${slugs.open}/items/1`);
    });

    it("outputs EPSG:3857 with Content-Crs", async () => {
      const res = await ogc(`/collections/${slugs.open}/items?crs=${encodeURIComponent(EPSG3857)}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-crs")).toBe(`<${EPSG3857}>`);
      const [x, y] = (await json(res)).features[0].geometry.coordinates;
      expect(x).toBeCloseTo(1491681.4, 0);
      expect(y).toBeCloseTo(6891041.2, -1);
    });

    it("filters by an attribute, and by datetime once a time attribute is set", async () => {
      const bearer = { Authorization: `Bearer ${await adminToken()}` };
      const byName = await json(
        await ogc(`/collections/${slugs.places}/items?name=Place%203`, bearer),
      );
      expect(byName.features.map((f: { id: number }) => f.id)).toEqual([3]);

      // Without a time attribute, datetime matches everything (D-088).
      const all = await json(
        await ogc(`/collections/${slugs.places}/items?datetime=2024-01-03&limit=100`, bearer),
      );
      expect(all.numberReturned).toBe(25);

      expect((await api("PATCH", `/layers/${ids.places}`, { timeAttribute: "seen" })).status).toBe(
        200,
      );
      const day = await json(
        await ogc(`/collections/${slugs.places}/items?datetime=2024-01-03`, bearer),
      );
      expect(day.features.map((f: { id: number }) => f.id)).toEqual([2]);
      const range = await json(
        await ogc(`/collections/${slugs.places}/items?datetime=../2024-01-04&limit=100`, bearer),
      );
      expect(range.features.map((f: { id: number }) => f.id)).toEqual([1, 2, 3]);
      const collection = await json(await ogc(`/collections/${slugs.places}`, bearer));
      expect(collection.extent.temporal.interval[0][0]).toMatch(/^2024-01-02/);
    });

    it("hides metadata computed over every row from a caller under a row rule (D-113)", async () => {
      // The time attribute is set by the test before.
      const admin = await json(
        await ogc(`/collections/${slugs.places}`, {
          Authorization: `Bearer ${await adminToken()}`,
        }),
      );
      expect(admin.extent.temporal.interval[0][0]).toMatch(/^2024-01-02/);
      const viewer = await json(
        await ogc(`/collections/${slugs.places}`, {
          Authorization: `Bearer ${await viewerToken()}`,
        }),
      );
      expect(viewer.id).toBe(slugs.places);
      expect(viewer).not.toHaveProperty("extent");
      const list = await json(
        await ogc("/collections", { Authorization: `Bearer ${await viewerToken()}` }),
      );
      const listed = list.collections.find((c: { id: string }) => c.id === slugs.places);
      expect(listed).toBeDefined();
      expect(listed).not.toHaveProperty("extent");
      // Through a public map the layer is read whole: the extent is there.
      const viaMap = await json(await ogc(`/collections/${slugs.places}?map=city-map`));
      expect(viaMap.extent.temporal.interval[0][0]).toMatch(/^2024-01-02/);
    });

    it("uses a text key as the feature id", async () => {
      const bearer = { Authorization: `Bearer ${await adminToken()}` };
      expect(await allIds(`/collections/${slugs.nokey}/items?limit=1`, bearer)).toEqual(["a", "b"]);
      expect((await ogc(`/collections/${slugs.nokey}/items/b`, bearer)).status).toBe(200);
    });

    it("pages a layer without a feature id by offset; its features have no id", async () => {
      const bearer = { Authorization: `Bearer ${await adminToken()}` };
      const seen = await allIds(`/collections/${slugs.numkey}/items?limit=2`, bearer);
      expect(seen).toEqual([undefined, undefined, undefined, undefined, undefined]);
      const names: string[] = [];
      let url: string | undefined = `/collections/${slugs.numkey}/items?limit=2`;
      while (url) {
        const body = await json(await ogc(url, bearer));
        names.push(
          ...body.features.map((f: { properties: { name: string } }) => f.properties.name),
        );
        url = link(body.links, "next");
      }
      expect(names.sort()).toEqual(["N1", "N2", "N3", "N4", "N5"]);
      expect((await ogc(`/collections/${slugs.numkey}/items/1`, bearer)).status).toBe(404);
      const settings = await json(await api("GET", `/layers/${ids.numkey}/feature-settings`));
      expect(settings.effectiveFeatureId).toBeNull();
    });
  });

  describe("the item API", () => {
    it("lists rows with the session, with estimate, feature id and cursors", async () => {
      const res = await api("GET", `/layers/${ids.places}/items?limit=10`);
      expect(res.status).toBe(200);
      const body = await json(res);
      expectDocumented("listLayerItems", 200, body);
      expect(body.rows).toHaveLength(10);
      expect(body.rows[0]).toMatchObject({ id: 1, geometryType: "Point" });
      expect(body.rows[0].bbox).toHaveLength(4);
      expect(body.featureId).toBe("id");
      expect(body.estimatedCount).toBe(25);
      expect(typeof body.next).toBe("string");
      expect(body.prev).toBeNull();
      expect(typeof body.elapsedMs).toBe("number");
      const second = await json(
        await api("GET", `/layers/${ids.places}/items?limit=10&cursor=${body.next}`),
      );
      expect(second.rows[0].id).toBe(11);
      expectDocumented("listLayerItems", 200, second);
    });

    it("filters with eq and contains, and counts", async () => {
      const eq = await json(await api("GET", `/layers/${ids.places}/items?eq.region=East`));
      expect(eq.rows.map((r: { id: number }) => r.id)).toEqual([5, 10, 15, 20, 25]);
      const contains = await json(
        await api("GET", `/layers/${ids.places}/items?contains.name=ace%202`),
      );
      expect(contains.rows.map((r: { id: number }) => r.id)).toEqual([2, 20, 21, 22, 23, 24, 25]);
      const count = await json(
        await api("GET", `/layers/${ids.places}/items/count?contains.name=ace%202`),
      );
      expect(count).toMatchObject({ count: 7 });
      expectDocumented("countLayerItems", 200, count);
      expect(typeof count.elapsedMs).toBe("number");
    });

    it("keeps the rows in a bbox, also when counting (D-153)", async () => {
      const box = "bbox=13.4025,52,13.4055,53";
      const page = await json(await api("GET", `/layers/${ids.places}/items?${box}`));
      expect(page.rows.map((r: { id: number }) => r.id)).toEqual([3, 4, 5]);
      const both = await json(
        await api("GET", `/layers/${ids.places}/items?${box}&eq.region=East`),
      );
      expect(both.rows.map((r: { id: number }) => r.id)).toEqual([5]);
      expect(
        await json(await api("GET", `/layers/${ids.places}/items/count?${box}`)),
      ).toMatchObject({ count: 3 });
      const bad = await api("GET", `/layers/${ids.places}/items?bbox=1,2,3`);
      expect(bad.status).toBe(400);
      expect((await json(bad)).error).toBe("invalid_query");
    });

    it("applies the viewer's row rule", async () => {
      const res = await api("GET", `/layers/${ids.places}/items`, undefined, "viewer");
      expect(res.status).toBe(200);
      expect((await json(res)).rows.map((r: { id: number }) => r.id)).toEqual([5, 10, 15, 20, 25]);
      const count = await json(
        await api("GET", `/layers/${ids.places}/items/count`, undefined, "viewer"),
      );
      expect(count.count).toBe(5);
      // No estimate of the whole table under a rule (D-113); admins get it.
      const listed = await json(
        await api("GET", `/layers/${ids.places}/items`, undefined, "viewer"),
      );
      expect(listed.estimatedCount).toBeNull();
      expectDocumented("listLayerItems", 200, listed);
      // Nor the layer's extent in the layer JSON.
      const layerJson = await json(await api("GET", `/layers/${ids.places}`, undefined, "viewer"));
      expect(layerJson.layer.access).toBe("rows");
      expect(layerJson.layer.extent).toBeNull();
      const adminLayer = await json(await api("GET", `/layers/${ids.places}`));
      expect(adminLayer.layer.extent).toHaveLength(4);
      // Not readable by the viewer: as unknown.
      expect((await api("GET", `/layers/${ids.nokey}/items`, undefined, "viewer")).status).toBe(
        404,
      );
    });

    it("sorts, pages forward, and says what can be sorted (D-164)", async () => {
      const seen: number[] = [];
      let cursor = "";
      do {
        const res = await api(
          "GET",
          `/layers/${ids.places}/items?limit=10&sort=-region${cursor && `&cursor=${cursor}`}`,
        );
        expect(res.status).toBe(200);
        const body = await json(res);
        expectDocumented("listLayerItems", 200, body);
        expect(body.prev).toBeNull();
        expect(body.sorting).toEqual({
          columns: ["id", "code", "name", "region", "seen"],
          limited: null,
        });
        seen.push(...body.rows.map((r: { id: number }) => r.id));
        cursor = body.next ?? "";
      } while (cursor);
      const down = Array.from({ length: 25 }, (_, i) => 25 - i);
      expect(seen).toEqual([...down.filter((i) => i % 5), ...down.filter((i) => i % 5 === 0)]);

      // Under the viewer's rule, with a filter; no row count of the table (D-113).
      const ruled = await json(
        await api(
          "GET",
          `/layers/${ids.places}/items?sort=-code&contains.name=2`,
          undefined,
          "viewer",
        ),
      );
      expect(ruled.rows.map((r: { id: number }) => r.id)).toEqual([25, 20]);
      expect(ruled.estimatedCount).toBeNull();
    });

    it("refuses a sort that does not fit, and a cursor of another one", async () => {
      const refused = async (table: string, q: string) => {
        const res = await api("GET", `/layers/${ids[table]}/items?${q}`);
        expect(res.status, q).toBe(400);
        return (await json(res)).error;
      };
      expect(await refused("places", "sort=nope")).toBe("invalid_query");
      expect(await refused("places", "sort=geom")).toBe("invalid_query");
      expect(await refused("places", "sort=")).toBe("invalid_query");
      expect(await refused("places", "sort=id&sort=name")).toBe("invalid_query");
      expect(await refused("numkey", "sort=name")).toBe("sort_not_available");
      expect((await json(await api("GET", `/layers/${ids.numkey}/items`))).sorting).toEqual({
        columns: [],
        limited: "no_feature_id",
      });
      const next = async (q: string) =>
        (await json(await api("GET", `/layers/${ids.places}/items?limit=1${q}`))).next;
      expect(await refused("places", `sort=name&cursor=${await next("")}`)).toBe("invalid_cursor");
      expect(await refused("places", `sort=name&cursor=${await next("&sort=-name")}`)).toBe(
        "invalid_cursor",
      );
      expect(await refused("places", `cursor=${await next("&sort=name")}`)).toBe("invalid_cursor");
      expect((await api("GET", `/layers/${ids.places}/items/count?sort=name`)).status).toBe(400);
    });

    describe("with a filter (D-163)", () => {
      const search = (filter: unknown, lang?: string, more: Record<string, string> = {}) =>
        new URLSearchParams({
          filter: typeof filter === "string" ? filter : JSON.stringify(filter),
          ...(lang ? { "filter-lang": lang } : {}),
          ...more,
        });
      const list = async (params: URLSearchParams, who = "admin") => {
        const res = await api("GET", `/layers/${ids.places}/items?${params}`, undefined, who);
        expect(res.status, String(params)).toBe(200);
        return (await json(res)).rows.map((r: { id: number }) => r.id);
      };

      it("takes CQL2 text, CQL2 JSON and a rule, and counts the same rows", async () => {
        const rule: RowRule = {
          any: [
            { attr: "id", op: "lt", value: 3 },
            { all: [EAST, { attr: "id", op: "ge", value: 20 }] },
          ],
        };
        const args = (op: string, name: string, value: unknown) => ({
          op,
          args: [{ property: name }, value],
        });
        const cql2 = {
          op: "or",
          args: [
            args("<", "id", 3),
            { op: "and", args: [args("=", "region", "East"), args(">=", "id", 20)] },
          ],
        };
        for (const params of [
          search("id < 3 OR (region = 'East' AND id >= 20)"),
          search(cql2, "cql2-json"),
          search(rule, "rule"),
        ]) {
          expect(await list(params)).toEqual([1, 2, 20, 25]);
          const count = await json(await api("GET", `/layers/${ids.places}/items/count?${params}`));
          expect(count.count).toBe(4);
          // Never wider than the viewer's own rows.
          expect(await list(params, "viewer")).toEqual([20, 25]);
        }
        expect(await list(search("id = 1 OR TRUE"), "viewer")).toEqual([5, 10, 15, 20, 25]);
      });

      it("reads coordinates as longitude and latitude, and combines with everything else", async () => {
        expect(await list(search("S_INTERSECTS(geom, BBOX(13.4025, 52, 13.4055, 53))"))).toEqual([
          3, 4, 5,
        ]);
        const all = { "contains.name": "2", bbox: "13.4,52,13.4225,53", sort: "-name", limit: "2" };
        const params = search("id > 2", undefined, all);
        expect(await list(params)).toEqual([22, 21]);
        const { next } = await json(await api("GET", `/layers/${ids.places}/items?${params}`));
        params.set("cursor", next);
        expect(await list(params)).toEqual([20, 12]);
      });

      it("answers 400 invalid_query for a filter that does not fit", async () => {
        for (const params of [
          search("nope = 1"),
          search("id ="),
          search("{", "cql2-json"),
          search("{", "rule"),
          search({ attr: "nope", op: "eq", value: 1 }, "rule"),
          search({ attr: "name", op: "like", pattern: "a%" }, "rule"),
          search("id = 1", "sql"),
          search({ op: { toString: 1 }, args: [] }, "cql2-json"),
          search(
            { op: "s_intersects", args: [{ property: "geom" }, { type: { toString: null } }] },
            "cql2-json",
          ),
        ]) {
          for (const path of ["items", "items/count"]) {
            const res = await api("GET", `/layers/${ids.places}/${path}?${params}`);
            expect(res.status, String(params)).toBe(400);
            expect((await json(res)).error).toBe("invalid_query");
          }
        }
      });
    });

    it("refuses unknown parameters and bad values with 400", async () => {
      for (const q of [
        "foo=1",
        "limit=0",
        "limit=201",
        "eq.nope=1",
        "contains.seen=1",
        "cursor=!",
        "filter-lang=sql",
        "filter-crs=x",
      ]) {
        const res = await api("GET", `/layers/${ids.places}/items?${q}`);
        expect(res.status, q).toBe(400);
        expect((await json(res)).error).toMatch(/^invalid_/);
      }
      expect((await api("GET", `/layers/${ids.places}/items/count?limit=5`)).status).toBe(400);
    });
  });

  describe("viewer search (D-134)", () => {
    const search = async (q: string) => {
      const res = await app.request(`/pub/maps/city-map/search?q=${encodeURIComponent(q)}`);
      expect(res.status).toBe(200);
      return (await json(res)).results as { attribute: string; value: string; featureId: number }[];
    };

    it("searches the attributes an admin marks searchable, through the map", async () => {
      expect(await search("place 2")).toEqual([]);
      const date = await api("PATCH", `/layers/${ids.places}`, { searchAttributes: ["seen"] });
      expect(date.status).toBe(400);
      expect((await json(date)).error).toBe("invalid_search_attributes");
      const ok = await api("PATCH", `/layers/${ids.places}`, {
        searchAttributes: ["name", "code"],
      });
      expect(ok.status).toBe(200);
      expect((await json(ok)).layer.searchAttributes).toEqual(["name", "code"]);
      const settings = await json(await api("GET", `/layers/${ids.places}/feature-settings`));
      expect(settings).toMatchObject({
        searchAttributes: ["name", "code"],
        searchCandidates: ["code", "name", "region"],
      });

      // Place 2 and Place 20 to 25: five at most, matched on the name, ignoring case.
      const named = await search("PLACE 2");
      expect(named).toHaveLength(5);
      for (const hit of named) {
        expect(hit).toMatchObject({ attribute: "name", value: expect.stringMatching(/^Place 2/) });
      }
      // P001 to P009 match on the code, not the name.
      const coded = await search("p00");
      expect(coded.map((h) => [h.attribute, h.value])).toEqual(
        [1, 2, 3, 4, 5].map((i) => ["code", `P00${i}`]),
      );
      expect((await api("PATCH", `/layers/${ids.places}`, { searchAttributes: [] })).status).toBe(
        200,
      );
      expect(await search("p00")).toEqual([]);
    });
  });

  describe("field settings (D-158)", () => {
    const styleLayers = async (slug: string, query = "") => {
      const body = await json(await app.request(`/pub/maps/${slug}/style.json${query}`));
      return body.metadata["karta:layers"];
    };

    it("saves them without a new revision, and puts them in the map's style", async () => {
      const before = (await json(await api("GET", `/layers/${ids.places}`))).layer;
      expect(before).toMatchObject({ fields: [], popupTitle: null });
      const res = await api("PATCH", `/layers/${ids.places}`, {
        fields: [
          { name: "seen", label: " Last seen ", format: { date: "long" } },
          { name: "id", format: { thousands: true, suffix: " ha" } },
          { name: "code", popup: false, display: "link", description: "Code" },
        ],
        popupTitle: "name",
      });
      expect(res.status).toBe(200);
      const body = await json(res);
      expectDocumented("updateLayer", 200, body);
      const fields = [
        { name: "seen", label: "Last seen", format: { date: "long" } },
        { name: "id", format: { thousands: true, suffix: " ha" } },
        { name: "code", popup: false, display: "link", description: "Code" },
      ];
      expect(body.layer).toMatchObject({ fields, popupTitle: "name", revision: before.revision });

      const [layer] = await styleLayers("city-map");
      expect(layer.popupTitle).toBe("name");
      expect(layer.fields).toEqual([
        { ...fields[0], kind: "date" },
        { ...fields[1], kind: "number" },
        { ...fields[2], kind: "text" },
      ]);
      const doc = await json(
        await app.request(`/ogc/collections/${slugs.places}/queryables?map=city-map`),
      );
      expect(doc.properties.seen.title).toBe("Last seen");
      expect(doc.properties.code).toMatchObject({ title: "code", description: "Code" });

      const cleared = await api("PATCH", `/layers/${ids.places}`, { fields: [], popupTitle: null });
      expect((await json(cleared)).layer).toMatchObject({ fields: [], popupTitle: null });
      expect((await styleLayers("city-map"))[0]).toMatchObject({ fields: [], popupTitle: null });
    });

    it("carries them only for the layers the caller reads", async () => {
      await api("PATCH", `/layers/${ids.nokey}`, { fields: [{ name: "name", label: "Hidden" }] });
      const viewerRole = viewer.roleId;
      const map = await testDb.query(
        "superuser",
        "insert into karta.maps (slug, title, visibility, owner_id) values ('mine', 'Mine', 'private', $1) returning id",
        [viewer.id],
      );
      await testDb.query(
        "superuser",
        "insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0), ($1, $3, 1)",
        [map.rows[0].id, ids.open, ids.nokey],
      );
      const token = async (admin: boolean) =>
        (await tokens.issue({ sub: viewer.id, role: viewerRole ?? "", admin })).token;
      const slugsOf = async (admin: boolean) =>
        (await styleLayers("mine", `?token=${await token(admin)}`)).map(
          (l: { slug: string }) => l.slug,
        );
      expect(await slugsOf(false)).toEqual([slugs.open]);
      expect(await slugsOf(true)).toEqual([slugs.open, slugs.nokey]);
      const text = await (
        await app.request(`/pub/maps/mine/style.json?token=${await token(false)}`)
      ).text();
      expect(text).not.toContain("Hidden");
    });

    it("says in the audit trail which of them changed", async () => {
      const last = async (body: unknown) => {
        expect((await api("PATCH", `/layers/${ids.numkey}`, body)).status).toBe(200);
        return (await audit.list({ limit: 1 })).events[0];
      };
      const fields = [{ name: "name", label: "Name", format: undefined, popup: false }];
      expect(await last({ title: "Numbers", fields, popupTitle: "name" })).toMatchObject({
        action: "update",
        entityType: "layer",
        entityId: ids.numkey,
        title: "Numbers",
        route: "/api/layers/:id",
        details: { fieldSettings: ["fields", "popupTitle"] },
      });
      // Sent again as they are, only the changed one is named; other changes have no details.
      expect((await last({ fields, popupTitle: null }))?.details).toEqual({
        fieldSettings: ["popupTitle"],
      });
      expect((await last({ fields, popupTitle: null }))?.details).toBeNull();
      expect((await last({ title: "Numkey" }))?.details).toBeNull();
    });

    it("refuses what does not fit, naming the attribute, and non-admins", async () => {
      const refused = async (body: unknown) => {
        const res = await api("PATCH", `/layers/${ids.places}`, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        const { error, attribute } = await json(res);
        return [error, attribute];
      };
      expect(await refused({ fields: [{ name: "nope" }] })).toEqual(["invalid_fields", "nope"]);
      expect(await refused({ fields: [{ name: "name", label: "" }] })).toEqual([
        "invalid_fields",
        "name",
      ]);
      expect(await refused({ popupTitle: "geom" })).toEqual(["invalid_popup_title", undefined]);
      expect(await refused({ popupTitle: 3 })).toEqual(["invalid_popup_title", undefined]);
      expect(await refused({ fields: [], nope: 1 })).toEqual(["invalid_body", undefined]);
      expect((await api("PATCH", `/layers/${ids.places}`, { fields: [] }, "viewer")).status).toBe(
        403,
      );
    });
  });

  describe("feature settings", () => {
    it("lists the candidates, admins only", async () => {
      const res = await api("GET", `/layers/${ids.places}/feature-settings`);
      expect(res.status).toBe(200);
      const body = await json(res);
      expectDocumented("getLayerFeatureSettings", 200, body);
      expect(body).toMatchObject({ featureIdColumn: null, effectiveFeatureId: "id" });
      expect(body.idCandidates).toEqual(expect.arrayContaining(["id", "code"]));
      expect(body.timeCandidates).toEqual(["seen"]);
      expect(
        (await api("GET", `/layers/${ids.places}/feature-settings`, undefined, "viewer")).status,
      ).toBe(403);
    });

    it("refuses a column that cannot be the id or the time, and non-admins", async () => {
      const name = await api("PATCH", `/layers/${ids.places}`, { featureIdColumn: "name" });
      expect(name.status).toBe(400);
      const body = await json(name);
      expect(body.error).toBe("invalid_feature_id_column");
      expect(body.message).toMatch(/NOT NULL/);
      const geom = await api("PATCH", `/layers/${ids.places}`, { featureIdColumn: "seen" });
      expect((await json(geom)).message).toMatch(/integer, text or uuid/);
      const time = await api("PATCH", `/layers/${ids.places}`, { timeAttribute: "name" });
      expect(time.status).toBe(400);
      expect((await json(time)).error).toBe("invalid_time_attribute");
      const viewerPatch = await api(
        "PATCH",
        `/layers/${ids.places}`,
        { featureIdColumn: "code" },
        "viewer",
      );
      expect(viewerPatch.status).toBe(403);
    });

    it("stores another id column without a new revision, and the primary key as null", async () => {
      const before = await testDb.query(
        "superuser",
        "select revision from karta.layers where id = $1",
        [ids.places],
      );
      const res = await api("PATCH", `/layers/${ids.places}`, { featureIdColumn: "code" });
      expect(res.status).toBe(200);
      const changed = await json(res);
      expectDocumented("updateLayer", 200, changed);
      const layer = changed.layer;
      expect(layer).toMatchObject({ featureIdColumn: "code", effectiveFeatureId: "code" });
      const after = await testDb.query(
        "superuser",
        "select revision from karta.layers where id = $1",
        [ids.places],
      );
      expect(after.rows[0].revision).toBe(before.rows[0].revision);
      const bearer = { Authorization: `Bearer ${await adminToken()}` };
      const one = await ogc(`/collections/${slugs.places}/items/P007`, bearer);
      expect(one.status).toBe(200);
      expect((await json(one)).id).toBe("P007");

      const back = await json(
        await api("PATCH", `/layers/${ids.places}`, { featureIdColumn: "id" }),
      );
      expect(back.layer).toMatchObject({ featureIdColumn: null, effectiveFeatureId: "id" });
      const shown = await json(await api("GET", `/layers/${ids.places}`));
      expect(shown.layer.effectiveFeatureId).toBe("id");
    });
  });
});
