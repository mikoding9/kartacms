/**
 * Sharing against PostgreSQL (D-071 to D-073): API keys, map visibility and
 * the tile path, with the catalog cache following NOTIFY.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { CurrentUser } from "../auth/guard.js";
import { CatalogCache, type CatalogSnapshot, loadCatalog } from "../catalog/cache.js";
import { parseServerRoles } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createMapService, type MapJson, type MapService } from "../maps/service.js";
import { createLayerRegistry, type Layer } from "../registry/layers.js";
import { noBundledGlyphs, unusedService } from "../testing/catalog.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { liveTileService } from "../tiles/cached.js";
import { createLiveTileEngine } from "../tiles/live.js";
import { createTileTokenService } from "../tiles/token.js";
import { hashKey, KEY_PATTERN } from "./key.js";
import { type ApiKeyJson, type ApiKeyService, createApiKeyService } from "./service.js";
import { createKeyUsage, type KeyUsage } from "./usage.js";

const USER_TABLES = `
  create schema city;
  create table city.parks (id integer primary key, name text, geom geometry(Point, 4326));
  insert into city.parks select i, 'Park ' || i, ST_SetSRID(ST_MakePoint(10 + i * 0.01, 50), 4326)
    from generate_series(1, 5) i;
  create table city.zones (id integer primary key, geom geometry(Polygon, 4326));
  insert into city.zones values (1, ST_GeomFromText('POLYGON((10 50, 11 50, 11 51, 10 51, 10 50))', 4326));
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

const APP = "http://maps.example.test";
/** The tile over the points at 10.0x E, 50 N. */
const TILE = "WebMercatorQuad/8/86/135";

describe.skipIf(!adminUrl)("sharing: keys, visibility and the tile path (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let cache: CatalogCache;
  let maps: MapService;
  let keys: ApiKeyService;
  let usage: KeyUsage;
  let parks: Layer;
  let zones: Layer;
  let admin: CurrentUser;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    admin = await addPerson(testDb, "Ada", "admin");
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    maps = createMapService(db);
    usage = createKeyUsage(db, { log: () => {} });
    keys = createApiKeyService(db, undefined, usage.used);
    // A long TTL: only NOTIFY can make the cache follow a change.
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
    parks = await registry.registerTable({ schema: "city", table: "parks", title: "Parks" });
    zones = await registry.registerTable({ schema: "city", table: "zones", title: "Zones" });
    const tokens = createTileTokenService({
      secret: "t".repeat(40),
      ttlSeconds: 300,
      apiKeys: async (hash) => (await cache.current()).apiKeysByHash.get(hash),
      onKeyUsed: usage.used,
    });
    app = createApp({
      serverRole: parseServerRoles("all"),
      pub: {
        catalog: cache,
        tokens,
        basemapStyles: { get: async () => undefined },
        ogcBaseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        glyphs: noBundledGlyphs,
        storage: { get: async () => null, presignGet: async () => "" },
      },
      ogc: {
        catalog: cache,
        tiles: liveTileService(createLiveTileEngine(db)),
        tokens,
        baseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        bundledFonts: [],
      },
      api: {
        authHandler: async () => new Response(null),
        resolveUser: async (h) => (h.get("x-test-user") === "admin" ? admin : null),
        publicAppUrl: APP,
        registry,
        uploads: unusedService(),
        jobs: unusedService(),
        tokens,
        styles: unusedService(),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps,
        basemaps: unusedService(),
        apiKeys: keys,
        users: unusedService(),
        teams: unusedService(),
        // No onChange: the cache must follow by NOTIFY alone.
      },
    });
  });
  afterAll(async () => {
    await usage?.stop();
    await cache?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });

  const api = (path: string, method = "GET", body?: unknown) =>
    app.request(`/api${path}`, {
      method,
      headers: { "x-test-user": "admin", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const tile = (layer: Layer, query = "", headers: Record<string, string> = {}) =>
    app.request(`/ogc/collections/${layer.slug}/tiles/${TILE}${query}`, { headers });
  const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

  /** Waits until the cache shows what we expect, failing after 3 s. */
  async function eventually(ok: (s: CatalogSnapshot) => boolean): Promise<void> {
    const deadline = Date.now() + 3000;
    for (;;) {
      if (ok(await cache.current())) return;
      if (Date.now() > deadline) throw new Error("The catalog did not catch up in time.");
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async function newMap(title: string): Promise<MapJson> {
    const res = await api("/maps", "POST", { title, layerIds: [parks.id] });
    expect(res.status).toBe(201);
    return ((await res.json()) as { map: MapJson }).map;
  }

  it("creates, lists and revokes keys through the API", async () => {
    const map = await newMap("Keys map");
    const created = await api(`/maps/${map.id}/keys`, "POST", { name: "Partner" });
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expectDocumented("createMapApiKey", 201, createdBody);
    const { key, secret } = createdBody as { key: ApiKeyJson; secret: string };
    expect(secret).toMatch(KEY_PATTERN);
    expect(secret.startsWith(`karta_${key.prefix}_`)).toBe(true);
    expect(key).toMatchObject({
      name: "Partner",
      kind: "map",
      map: { id: map.id, slug: map.slug, title: "Keys map" },
      user: { id: admin.id, name: "Ada", email: "ada@example.test" },
      status: "active",
      expiresAt: null,
      revokedAt: null,
    });
    expect(JSON.stringify(key)).not.toContain(secret);
    const stored = await testDb.query(
      "superuser",
      "select key_hash from karta.api_keys where id = $1",
      [key.id],
    );
    expect(stored.rows[0].key_hash).toBe(hashKey(secret));

    const personal = await api("/api-keys", "POST", {
      name: "QGIS",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(personal.status).toBe(201);
    const personalBody = await personal.json();
    expectDocumented("createPersonalApiKey", 201, personalBody);
    const mine = (personalBody as { key: ApiKeyJson }).key;
    expect(mine).toMatchObject({ kind: "personal", map: null, user: { id: admin.id } });

    const got = ((await (await api(`/maps/${map.id}`)).json()) as { map: MapJson }).map;
    expect(got).toMatchObject({ visibility: "private", activeKeyCount: 1 });
    expect(got.layers[0]?.layer.visibility).toBe("private");

    const list = async (query: string) => {
      const body = await (await api(`/api-keys${query}`)).json();
      expectDocumented("listApiKeys", 200, body);
      return (body as { keys: ApiKeyJson[] }).keys.map((k) => k.id);
    };
    expect(await list(`?mapId=${map.id}`)).toEqual([key.id]);
    expect(await list("?kind=personal")).toContain(mine.id);
    expect(await list("?kind=personal")).not.toContain(key.id);

    const revoked = await api(`/api-keys/${key.id}/revoke`, "POST");
    expect(revoked.status).toBe(200);
    const revokedBody = await revoked.json();
    expectDocumented("revokeApiKey", 200, revokedBody);
    const first = (revokedBody as { key: ApiKeyJson }).key;
    expect(first.status).toBe("revoked");
    const again = (
      (await (await api(`/api-keys/${key.id}/revoke`, "POST")).json()) as {
        key: ApiKeyJson;
      }
    ).key;
    expect(again.revokedAt).toBe(first.revokedAt);
    expect(await list("?status=revoked")).toContain(key.id);
    expect(await list("?status=active")).not.toContain(key.id);
    const after = ((await (await api(`/maps/${map.id}`)).json()) as { map: MapJson }).map;
    expect(after.activeKeyCount).toBe(0);
    const summary = ((await (await api("/maps")).json()) as { maps: MapJson[] }).maps.find(
      (m) => m.id === map.id,
    );
    expect(summary).toMatchObject({ visibility: "private", activeKeyCount: 0 });

    const unknownMap = await api("/maps/00000000-0000-4000-8000-000000000000/keys", "POST", {
      name: "x",
    });
    expect(unknownMap.status).toBe(404);
    expect(((await unknownMap.json()) as { error: string }).error).toBe("map_not_found");
    const unknownKey = await api("/api-keys/00000000-0000-4000-8000-000000000000/revoke", "POST");
    expect(unknownKey.status).toBe(404);
    expect(((await unknownKey.json()) as { error: string }).error).toBe("api_key_not_found");
  });

  it("refuses a revoked key once the catalog reloads on NOTIFY", async () => {
    const map = await newMap("Revoke map");
    const { key, secret } = await keys.createMapKey(map.id, { name: "k" }, admin.id);
    await eventually((s) => s.apiKeysByHash.has(hashKey(secret)));
    expect((await tile(parks, "", bearer(secret))).status).toBe(200);
    // A map key does not read a private layer outside its map.
    expect((await tile(zones, "", bearer(secret))).status).toBe(404);

    await keys.revoke(key.id);
    await eventually((s) => !s.apiKeysByHash.has(hashKey(secret)));
    const refused = await tile(parks, "", bearer(secret));
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_api_key");
  });

  it("makes a private layer readable anonymously through a public map, only with ?map=", async () => {
    const map = await newMap("Public map");
    expect((await tile(parks, `?map=${map.slug}`)).status).toBe(404);

    const res = await api(`/maps/${map.id}/visibility`, "POST", { visibility: "public" });
    expect(res.status).toBe(200);
    const updated = ((await res.json()) as { map: MapJson }).map;
    expect(updated).toMatchObject({ visibility: "public", revision: map.revision });
    await eventually((s) => s.mapsById.get(map.id)?.visibility === "public");

    const through = await tile(parks, `?map=${map.slug}`);
    expect(through.status).toBe(200);
    expect(through.headers.get("cache-control")).toBe("public, no-cache");
    expect((await through.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect((await tile(parks)).status).toBe(404);
    expect((await tile(zones, `?map=${map.slug}`)).status).toBe(404);
    const style = await app.request(`/pub/maps/${map.slug}/style.json`);
    expect(style.status).toBe(200);
    expect(style.headers.get("cache-control")).toBe("public, no-cache");

    // A save ignores visibility, and making it private closes it again.
    const saved = await api(`/maps/${map.id}`, "PUT", {
      ...updated,
      visibility: "private",
      layers: updated.layers,
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { map: MapJson }).map.visibility).toBe("public");
    await api(`/maps/${map.id}/visibility`, "POST", { visibility: "private" });
    await eventually((s) => s.mapsById.get(map.id)?.visibility === "private");
    expect((await tile(parks, `?map=${map.slug}`)).status).toBe(404);
  });

  it("lets a map key read through /ogc directly and exchange for a map token", async () => {
    const map = await newMap("QGIS map");
    const { key, secret } = await keys.createMapKey(map.id, { name: "QGIS" }, admin.id);
    expect(key.lastUsedAt).toBeNull();
    await eventually((s) => s.apiKeysByHash.has(hashKey(secret)));

    expect((await tile(parks, `?api_key=${secret}`)).status).toBe(200);
    const list = await app.request("/ogc/collections", { headers: bearer(secret) });
    const { collections } = (await list.json()) as { collections: { id: string }[] };
    expect(collections.map((c) => c.id)).toEqual([parks.slug]);
    // Tiles note the use in memory; it is written later, for all keys together (D-198).
    const lastUsed = async () => (await keys.list({ mapId: map.id }))[0]?.lastUsedAt;
    expect(await lastUsed()).toBeNull();
    await usage.flush();
    expect(await lastUsed()).toBeInstanceOf(Date);

    const exchanged = await app.request("/api/tile-tokens", {
      method: "POST",
      headers: bearer(secret),
    });
    expect(exchanged.status).toBe(200);
    const issued = await exchanged.json();
    expectDocumented("createTileToken", 200, issued);
    const { token } = issued as { token: string };
    expect((await tile(parks, `?map=${map.slug}`, bearer(token))).status).toBe(200);
    expect((await tile(zones, `?map=${map.slug}`, bearer(token))).status).toBe(404);
    const style = await app.request(`/pub/maps/${map.slug}/style.json`, { headers: bearer(token) });
    expect(style.status).toBe(200);
  });

  it("refuses a key from its expiry on, on the tile path and at the exchange", async () => {
    const map = await newMap("Expiring map");
    const expiresAt = new Date(Date.now() + 1500);
    const { key, secret } = await keys.createMapKey(map.id, { name: "short", expiresAt }, admin.id);
    await eventually((s) => s.apiKeysByHash.has(hashKey(secret)));
    expect((await tile(parks, "", bearer(secret))).status).toBe(200);
    const exchanged = await app.request("/api/tile-tokens", {
      method: "POST",
      headers: bearer(secret),
    });
    const body = (await exchanged.json()) as { expiresAt: string };
    expect(new Date(body.expiresAt).getTime()).toBeLessThanOrEqual(expiresAt.getTime());

    await new Promise((r) => setTimeout(r, Math.max(0, expiresAt.getTime() - Date.now() + 50)));
    expect((await tile(parks, "", bearer(secret))).status).toBe(401);
    const late = await app.request("/api/tile-tokens", { method: "POST", headers: bearer(secret) });
    expect(late.status).toBe(401);
    const [listed] = await keys.list({ mapId: map.id });
    expect(listed).toMatchObject({ id: key.id, status: "expired" });
    expect((await keys.list({ status: "expired" })).map((k) => k.id)).toContain(key.id);
  });

  it("deletes a map's keys with the map", async () => {
    const map = await newMap("Doomed map");
    const { secret } = await keys.createMapKey(map.id, { name: "k" }, admin.id);
    await eventually((s) => s.apiKeysByHash.has(hashKey(secret)));
    expect((await api(`/maps/${map.id}`, "DELETE")).status).toBe(204);
    const rows = await testDb.query("superuser", "select 1 from karta.api_keys where map_id = $1", [
      map.id,
    ]);
    expect(rows.rowCount).toBe(0);
    await eventually((s) => !s.apiKeysByHash.has(hashKey(secret)));
    expect((await tile(parks, "", bearer(secret))).status).toBe(401);
  });

  it("notes the use of a personal key on /api (D-198)", async () => {
    const { key, secret } = await keys.createPersonalKey({ name: "script" }, admin.id);
    expect(await keys.resolve(secret)).toMatchObject({ id: key.id });
    await usage.flush();
    const listed = await keys.list({ kind: "personal" });
    expect(listed.find((k) => k.id === key.id)?.lastUsedAt).toBeInstanceOf(Date);
  });

  it("stops a personal key when its user is disabled", async () => {
    const { secret } = await keys.createPersonalKey({ name: "mine" }, admin.id);
    await eventually((s) => s.apiKeysByHash.has(hashKey(secret)));
    expect((await tile(zones, "", bearer(secret))).status).toBe(200);
    // No user-management writes exist yet; the one that comes will send NOTIFY "user".
    await testDb.query("superuser", "update karta.users set status = 'disabled' where id = $1", [
      admin.id,
    ]);
    await testDb.query(
      "superuser",
      `select pg_notify('karta_catalog', '{"entity":"user","id":"x","action":"update"}')`,
    );
    await eventually((s) => s.apiKeysByHash.get(hashKey(secret))?.userActive === false);
    expect((await tile(zones, "", bearer(secret))).status).toBe(404);
    expect(
      (await app.request("/api/tile-tokens", { method: "POST", headers: bearer(secret) })).status,
    ).toBe(401);
    await testDb.query("superuser", "update karta.users set status = 'active' where id = $1", [
      admin.id,
    ]);
  });
});
