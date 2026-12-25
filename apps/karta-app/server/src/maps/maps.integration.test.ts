import type { RowRule } from "@karta/job-types/row-rule";
import { type StyleSpecification, validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import type { BasemapCheckResult } from "../basemaps/check.js";
import { type BasemapService, createBasemapService } from "../basemaps/service.js";
import { CatalogCache, type CatalogSnapshot, loadCatalog } from "../catalog/cache.js";
import { parseServerRoles } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { OutboundError } from "../net/types.js";
import { createLayerRegistry, type Layer, type LayerRegistry } from "../registry/layers.js";
import { mapRoutes } from "../routes/maps.js";
import { pubRoutes } from "../routes/pub.js";
import { createStyleService, type StyleService } from "../styles/service.js";
import { noBundledGlyphs, unusedService } from "../testing/catalog.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileTokenService } from "../tiles/token.js";
import { createMapService, type MapLayerInput, type MapService } from "./service.js";

/** The user's data: points, lines and polygons in different places. */
const USER_TABLES = `
  create schema city;
  create table city.parks (id integer primary key, name text, geom geometry(Point, 4326));
  insert into city.parks select i, 'Park ' || i, ST_SetSRID(ST_MakePoint(10 + i * 0.01, 50), 4326)
    from generate_series(1, 5) i;
  create table city.roads (id integer primary key, geom geometry(LineString, 4326));
  insert into city.roads values (1, ST_GeomFromText('LINESTRING(10 50, 11 51)', 4326));
  create table city.zones (id integer primary key, geom geometry(Polygon, 4326));
  insert into city.zones values (1, ST_GeomFromText('POLYGON((100 0, 101 0, 101 1, 100 1, 100 0))', 4326));
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

const APP = "http://maps.example.test";
const STREETS = "https://basemaps.example.test/streets/style.json";

describe.skipIf(!adminUrl)("maps and basemaps (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;
  let styles: StyleService;
  let maps: MapService;
  let basemaps: BasemapService;
  let cache: CatalogCache;
  let parks: Layer;
  let roads: Layer;
  let zones: Layer;
  let ownerId: string;
  let ada: CurrentUser;
  /** What the fake outbound check answers. */
  let checkAnswer: "ok" | "down" = "ok";
  const checked: string[] = [];
  const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    ada = await addPerson(testDb, "Ada", "admin");
    ownerId = ada.id;
    db = createDb(testDb.urlFor("karta_app"), "5s");
    registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    styles = createStyleService(db, { pubBaseUrl: `${APP}/pub` });
    maps = createMapService(db);
    basemaps = createBasemapService(db, {
      style: {
        async fetchJson(url) {
          checked.push(url);
          if (checkAnswer === "down") throw new OutboundError("network", "down");
          return { url, json: { version: 8, name: "Streets", sources: {}, layers: [] } };
        },
      },
      tile: {
        async fetch(url) {
          checked.push(url);
          if (checkAnswer === "down") throw new OutboundError("timeout", "slow");
          return {
            url,
            status: 200,
            headers: new Headers({ "content-type": "image/png" }),
            body: new Uint8Array(),
          };
        },
      },
    });
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
    parks = await registry.registerTable({ schema: "city", table: "parks", title: "Parks" });
    roads = await registry.registerTable({ schema: "city", table: "roads", title: "Roads" });
    zones = await registry.registerTable({ schema: "city", table: "zones", title: "Zones" });
  });
  afterAll(async () => {
    await cache?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });

  const failure = (p: Promise<unknown>) =>
    p.then(
      () => "no error",
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return `${e.status} ${e.code}`;
      },
    );

  /** Waits until the cache shows what we expect, failing after 2 s. */
  async function eventually(ok: (s: CatalogSnapshot) => boolean): Promise<CatalogSnapshot> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const s = await cache.current();
      if (ok(s) || Date.now() > deadline) return s;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const ml = (layer: Layer, over: Partial<MapLayerInput> = {}): MapLayerInput => ({
    layerId: layer.id,
    styleId: null,
    visible: true,
    opacity: 1,
    ...over,
  });

  const defaultBasemap = async () => (await basemaps.list()).find((b) => b.isDefault);

  it("creates, lists, renames and saves a map, bumping the revision", async () => {
    const created = await maps.create(
      { title: "City map", layerIds: [parks.id, roads.id] },
      ownerId,
    );
    expect(created).toMatchObject({
      slug: "city-map",
      title: "City map",
      description: null,
      basemapId: null,
      noBasemap: false,
      visibility: "private",
      view: null,
      revision: 1,
      owner: { id: ownerId, name: "Ada" },
    });
    expect(created.layers).toEqual([
      {
        layerId: parks.id,
        styleId: null,
        visible: true,
        opacity: 1,
        groupId: null,
        filter: null,
        interaction: null,
        style: null,
        below: null,
        filterProblem: null,
        closed: false,
        layer: {
          id: parks.id,
          slug: "parks",
          title: "Parks",
          geometryType: "Point",
          kind: "vector",
          visibility: "private",
        },
        styleName: "Default",
      },
      expect.objectContaining({ layerId: roads.id, styleName: "Default" }),
    ]);

    const second = await maps.create({ title: "City map" }, null);
    expect(second.slug).toBe("city-map-2");
    expect(second.owner).toBeNull();
    const odd = await maps.create({ title: "!!!" }, null);
    expect(odd.slug).toBe("map");

    const list = await maps.list();
    expect(list.map((m) => m.slug)).toEqual(["map", "city-map-2", "city-map"]);
    const first = list.find((m) => m.id === created.id);
    expect(first).toMatchObject({ layerCount: 2, basemapName: "OpenFreeMap Liberty" });
    expect(first?.layerTitles).toHaveLength(2);
    expect(first).not.toHaveProperty("layers");

    const renamed = await maps.update(created.id, {
      title: "Town",
      slug: "town",
      description: "D",
    });
    expect(renamed).toMatchObject({ title: "Town", slug: "town", description: "D", revision: 2 });
    expect(await failure(maps.update(created.id, { slug: "city-map-2" }))).toBe(
      "409 map_slug_taken",
    );

    const red = await styles.create(
      roads.id,
      {
        name: "Red",
        spec: { layers: [{ id: "line", type: "line", paint: { "line-color": "#f00" } }] },
      },
      null,
    );
    const positron = (await basemaps.list()).find((b) => b.name === "OpenFreeMap Positron");
    const view = { center: [10.5, 50.5] as [number, number], zoom: 9, bearing: 15, pitch: 30 };
    const saved = await maps.replace(created.id, {
      revision: 2,
      slug: "town",
      title: "Town",
      description: null,
      basemapId: positron?.id ?? null,
      noBasemap: false,
      view,
      layers: [ml(zones), ml(roads, { styleId: red.id, visible: false, opacity: 0.4 })],
    });
    expect(saved.revision).toBe(3);
    expect(saved.view).toEqual(view);
    expect(saved.basemapId).toBe(positron?.id);
    expect(saved.layers.map((l) => [l.layer.slug, l.styleName, l.visible, l.opacity])).toEqual([
      ["zones", "Default", true, 1],
      ["roads", "Red", false, 0.4],
    ]);
    const positions = await testDb.query(
      "superuser",
      "select layer_id, position from karta.map_layers where map_id = $1 order by position",
      [created.id],
    );
    expect(positions.rows).toEqual([
      { layer_id: zones.id, position: 0 },
      { layer_id: roads.id, position: 1 },
    ]);
    expect((await maps.list()).find((m) => m.id === created.id)).toMatchObject({
      layerCount: 2,
      basemapName: "OpenFreeMap Positron",
    });
    expect(await styles.list(roads.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: red.id, usedBy: 1 })]),
    );

    await maps.remove(second.id);
    expect(await failure(maps.get(second.id))).toBe("404 map_not_found");
    expect(await failure(maps.remove(second.id))).toBe("404 map_not_found");
    expect(await failure(maps.get("nope"))).toBe("404 map_not_found");
  });

  it("refuses a stale revision and bad documents", async () => {
    const map = await maps.create({ title: "Checks" }, null);
    const doc = {
      revision: 1,
      slug: map.slug,
      title: "Checks",
      description: null,
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: [ml(parks)],
    };
    const otherStyle = (await styles.list(roads.id))[0];
    for (const [expected, changes] of [
      ["409 map_changed", { revision: 7 }],
      ["409 map_slug_taken", { slug: "town" }],
      ["400 duplicate_layer", { layers: [ml(parks), ml(parks)] }],
      [
        "422 layer_not_found",
        { layers: [ml(parks, { layerId: "00000000-0000-4000-8000-000000000000" })] },
      ],
      ["422 style_not_found", { layers: [ml(parks, { styleId: otherStyle?.id ?? "" })] }],
      ["422 basemap_not_found", { basemapId: "00000000-0000-4000-8000-000000000000" }],
      ["400 invalid_body", { noBasemap: true, basemapId: (await defaultBasemap())?.id ?? null }],
    ] as const) {
      expect(await failure(maps.replace(map.id, { ...doc, ...changes })), expected).toBe(expected);
    }
    expect(await failure(maps.create({ title: "X", layerIds: [parks.id, parks.id] }, null))).toBe(
      "400 duplicate_layer",
    );
    expect(
      await failure(
        maps.create({ title: "X", layerIds: ["00000000-0000-4000-8000-000000000000"] }, null),
      ),
    ).toBe("422 layer_not_found");
    // Nothing was written.
    expect((await maps.get(map.id)).revision).toBe(1);
  });

  it("lets exactly one of two saves from the same revision win", async () => {
    const map = await maps.create({ title: "Race" }, null);
    const save = (layer: Layer) =>
      maps.replace(map.id, {
        revision: 1,
        slug: map.slug,
        title: `Race ${layer.slug}`,
        description: null,
        basemapId: null,
        noBasemap: false,
        view: null,
        layers: [ml(layer)],
      });
    const results = await Promise.allSettled([save(parks), save(roads), save(zones)]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(
      lost.map((r) => `${(r.reason as ApiError).status} ${(r.reason as ApiError).code}`),
    ).toEqual(["409 map_changed", "409 map_changed"]);
    const after = await maps.get(map.id);
    expect(after.revision).toBe(2);
    expect(after.layers).toHaveLength(1);
  });

  it("duplicates a map with its layers, basemap and view", async () => {
    const positron = (await basemaps.list()).find((b) => b.name === "OpenFreeMap Positron");
    const source = await maps.create({ title: "Original", layerIds: [parks.id, roads.id] }, null);
    const view = { center: [1, 2] as [number, number], zoom: 3, bearing: 0, pitch: 0 };
    await maps.replace(source.id, {
      revision: 1,
      slug: source.slug,
      title: "Original",
      description: "About",
      basemapId: positron?.id ?? null,
      noBasemap: false,
      view,
      layers: [ml(roads, { opacity: 0.5 }), ml(parks, { visible: false })],
    });
    const copy = await maps.duplicate(source.id, undefined, ownerId);
    expect(copy).toMatchObject({
      title: "Original (copy)",
      slug: "original-copy",
      description: "About",
      basemapId: positron?.id,
      view,
      revision: 1,
      owner: { id: ownerId },
    });
    expect(copy.layers.map((l) => [l.layerId, l.visible, l.opacity])).toEqual([
      [roads.id, true, 0.5],
      [parks.id, false, 1],
    ]);
    const named = await maps.duplicate(source.id, "Original", null);
    expect(named.slug).toBe("original-2");
    const long = await maps.create({ title: "x".repeat(200) }, null);
    expect((await maps.duplicate(long.id, undefined, null)).title).toHaveLength(200);
  });

  it("follows deletes: layers leave their maps, styles and basemaps fall back", async () => {
    const extra = await registry
      .registerTable({ schema: "city", table: "zones", title: "Z" })
      .catch(() => undefined);
    expect(extra).toBeUndefined(); // already registered
    await testDb.query(
      "superuser",
      "create table city.trees (id integer primary key, geom geometry(Point, 4326)); grant select on city.trees to karta_app",
    );
    const trees = await registry.registerTable({ schema: "city", table: "trees" });
    const blue = await styles.create(parks.id, { name: "Blue" }, null);
    const extraBasemap = await basemaps.create({
      name: "Tiles",
      type: "raster_tiles",
      url: "https://tiles.example.test/{z}/{x}/{y}.png",
    });
    expect(extraBasemap).toMatchObject({ isDefault: false, usedBy: 0 });
    const map = await maps.create({ title: "Cascade", layerIds: [trees.id, parks.id] }, null);
    await maps.replace(map.id, {
      revision: 1,
      slug: map.slug,
      title: "Cascade",
      description: null,
      basemapId: extraBasemap.id,
      noBasemap: false,
      view: null,
      layers: [ml(trees), ml(parks, { styleId: blue.id })],
    });
    expect((await basemaps.list()).find((b) => b.id === extraBasemap.id)?.usedBy).toBe(1);
    expect(await maps.usingLayer(trees.id)).toEqual({
      maps: [
        { id: map.id, slug: map.slug, title: "Cascade", blocksDelete: false, opensLayer: false },
      ],
      otherMaps: 0,
      otherOpening: 0,
    });
    expect(await failure(maps.usingLayer("00000000-0000-4000-8000-000000000000"))).toBe(
      "404 layer_not_found",
    );

    await registry.remove(trees.id, null);
    await styles.remove(parks.id, blue.id, null);
    await basemaps.remove(extraBasemap.id);

    const after = await maps.get(map.id);
    expect(after.basemapId).toBeNull();
    expect(after.layers).toEqual([
      expect.objectContaining({ layerId: parks.id, styleId: null, styleName: "Default" }),
    ]);
    // The cache follows each delete through NOTIFY.
    const snapshot = await eventually(
      (s) =>
        s.mapsById.get(map.id)?.basemapId === null && s.mapsById.get(map.id)?.layers.length === 1,
    );
    expect(snapshot.mapsById.get(map.id)?.layers).toEqual([
      {
        layerId: parks.id,
        styleId: null,
        visible: true,
        opacity: 1,
        groupId: null,
        filter: null,
        interaction: null,
        style: null,
        below: null,
      },
    ]);
  });

  it("manages basemaps: checks, unique names, the default swap, no deleting the default", async () => {
    checked.length = 0;
    const vector = await basemaps.create({
      name: "Streets",
      type: "vector_style",
      url: STREETS,
      attribution: "© Streets",
    });
    expect(checked).toEqual([STREETS]);
    expect(vector).toMatchObject({ isDefault: false, attribution: "© Streets", usedBy: 0 });
    expect(
      await failure(basemaps.create({ name: "Streets", type: "vector_style", url: STREETS })),
    ).toBe("409 basemap_name_taken");
    expect(
      await failure(
        basemaps.create({ name: "No tiles", type: "raster_tiles", url: "https://x.example/t.png" }),
      ),
    ).toBe("422 invalid_basemap");
    checkAnswer = "down";
    try {
      expect(
        await failure(basemaps.create({ name: "Down", type: "vector_style", url: STREETS })),
      ).toBe("422 basemap_unreachable");
      // A change that keeps the URL and type needs no check.
      expect((await basemaps.update(vector.id, { name: "Streets 2" })).name).toBe("Streets 2");
      expect(await failure(basemaps.update(vector.id, { url: `${STREETS}?v=2` }))).toBe(
        "422 basemap_unreachable",
      );
      const result: BasemapCheckResult = await basemaps.check("vector_style", STREETS);
      expect(result).toMatchObject({ ok: false, error: "basemap_unreachable" });
    } finally {
      checkAnswer = "ok";
    }
    expect(await basemaps.check("vector_style", STREETS)).toEqual({ ok: true, name: "Streets" });
    expect(await failure(basemaps.update(vector.id, { name: "OpenFreeMap Dark" }))).toBe(
      "409 basemap_name_taken",
    );

    const previous = await defaultBasemap();
    expect(await failure(basemaps.remove(previous?.id ?? ""))).toBe("409 basemap_is_default");
    const made = await basemaps.setDefault(vector.id);
    expect(made.isDefault).toBe(true);
    const list = await basemaps.list();
    expect(list[0]?.id).toBe(vector.id);
    expect(list.filter((b) => b.isDefault)).toHaveLength(1);
    // The default changes in the catalog too.
    const snapshot = await eventually((s) => s.basemaps.find((b) => b.isDefault)?.id === vector.id);
    expect(snapshot.basemaps[0]?.id).toBe(vector.id);

    await basemaps.remove(previous?.id ?? "");
    expect(await failure(basemaps.remove(previous?.id ?? ""))).toBe("404 basemap_not_found");
    // Put the seeded default back for the tests that follow.
    const liberty = await basemaps.create({
      name: "OpenFreeMap Liberty",
      type: "vector_style",
      url: STREETS,
    });
    await basemaps.setDefault(liberty.id);
    await basemaps.remove(vector.id);
  });

  it("reloads the catalog on NOTIFY map", async () => {
    const map = await maps.create({ title: "Notified", layerIds: [parks.id] }, null);
    let snapshot = await eventually((s) => s.mapsBySlug.has("notified"));
    expect(snapshot.mapsBySlug.get("notified")).toMatchObject({
      id: map.id,
      title: "Notified",
      view: null,
      layers: [{ layerId: parks.id, styleId: null, visible: true, opacity: 1 }],
    });
    await maps.update(map.id, { slug: "renamed" });
    snapshot = await eventually((s) => s.mapsBySlug.has("renamed"));
    expect(snapshot.mapsBySlug.has("notified")).toBe(false);
    await maps.remove(map.id);
    snapshot = await eventually((s) => !s.mapsById.has(map.id));
    expect(snapshot.mapsById.has(map.id)).toBe(false);
  });

  it("serves /pub/maps/:slug/style.json end to end", async () => {
    const remote = {
      version: 8,
      sources: { base: { type: "vector", tiles: ["https://b.example/{z}/{x}/{y}.pbf"] } },
      layers: [{ id: "background", type: "background" }],
    } as StyleSpecification;
    const app = createApp({
      serverRole: parseServerRoles("all"),
      pub: {
        catalog: cache,
        tokens,
        basemapStyles: { get: async (url) => ({ style: structuredClone(remote), styleUrl: url }) },
        ogcBaseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        glyphs: noBundledGlyphs,
        storage: { get: async () => null, presignGet: async () => "" },
      },
      ogc: {
        catalog: cache,
        tiles: unusedService(),
        tokens,
        baseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        bundledFonts: [],
      },
      api: {
        authHandler: async () => new Response(null),
        resolveUser: async (h) => (h.get("x-test-user") === "admin" ? ada : null),
        publicAppUrl: APP,
        registry,
        uploads: unusedService(),
        jobs: unusedService(),
        tokens,
        styles,
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps,
        basemaps,
        apiKeys: unusedService(),
        users: unusedService(),
        teams: unusedService(),
      },
    });
    const api = (path: string, method = "GET", body?: unknown) =>
      app.request(`/api${path}`, {
        method,
        headers: { "x-test-user": "admin", "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // Through the API, as the SPA does it.
    const created = await api("/maps", "POST", {
      title: "Public view",
      layerIds: [zones.id, roads.id, parks.id],
    });
    expect(created.status).toBe(201);
    const { map } = (await created.json()) as { map: { id: string; slug: string } };
    const using = await api(`/layers/${parks.id}/maps`);
    expect(using.status).toBe(200);
    expectDocumented("listLayerMaps", 200, await using.json());
    const saved = await api(`/maps/${map.id}`, "PUT", {
      revision: 1,
      slug: map.slug,
      title: "Public view",
      description: null,
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: [
        { layerId: roads.id, styleId: null, visible: true, opacity: 0.5 },
        { layerId: parks.id, styleId: null, visible: false, opacity: 1 },
        { layerId: zones.id, styleId: null, visible: true, opacity: 1 },
      ],
    });
    expect(saved.status).toBe(200);
    const stale = await api(`/maps/${map.id}`, "PUT", {
      revision: 1,
      slug: map.slug,
      title: "Late",
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: [],
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "map_changed" });

    await eventually((s) => s.mapsBySlug.get(map.slug)?.layers[0]?.layerId === roads.id);
    const token = (await tokens.issue({ sub: ownerId, teams: [], admin: true })).token;
    const res = await app.request(`/pub/maps/${map.slug}/style.json?token=${token}`);
    expect(res.status).toBe(200);
    const style = (await res.json()) as StyleSpecification;
    expectDocumented("getMapStyle", 200, style);
    const layerStyle = await app.request(`/pub/layers/${parks.slug}/style.json?token=${token}`);
    expect(layerStyle.status).toBe(200);
    expectDocumented("getLayerStyle", 200, await layerStyle.json());
    expect(style.name).toBe("Public view");
    expect(style.layers.map((l) => l.id)).toEqual([
      "background",
      "karta:roads:line",
      "karta:parks:circle",
      "karta:zones:fill",
      "karta:zones:outline",
    ]);
    const byId = Object.fromEntries(style.layers.map((l) => [l.id, l as Record<string, unknown>]));
    expect(byId["karta:roads:line"]?.paint).toMatchObject({ "line-opacity": 0.5 });
    expect(byId["karta:parks:circle"]?.layout).toMatchObject({ visibility: "none" });
    expect(byId["karta:zones:fill"]).not.toHaveProperty("layout.visibility");
    // Fitted to the visible layers: roads near (10.5, 50.5) and zones near (100.5, 0.5).
    expect(style.center?.[0]).toBeGreaterThan(40);
    expect(style.center?.[0]).toBeLessThan(70);
    expect(style.metadata).toMatchObject({
      "karta:map": map.id,
      "karta:basemap": (await defaultBasemap())?.id,
      "karta:basemapStatus": "ok",
    });
    expect(
      (style.metadata as { "karta:layers": { slug: string }[] })["karta:layers"].map((l) => l.slug),
    ).toEqual(["roads", "parks", "zones"]);
    const etag = res.headers.get("etag") ?? "";
    const again = await app.request(`/pub/maps/${map.slug}/style.json?token=${token}`, {
      headers: { "If-None-Match": etag },
    });
    expect(again.status).toBe(304);

    // A saved view, then a deleted basemap: the default takes its place.
    const checkedUrl = await api("/basemaps/check", "POST", {
      type: "raster_tiles",
      url: "https://r.example/{z}/{x}/{y}.png",
    });
    expect(checkedUrl.status).toBe(200);
    expectDocumented("checkBasemap", 200, await checkedUrl.json());
    const createdBasemap = await api("/basemaps", "POST", {
      name: "Raster",
      type: "raster_tiles",
      url: "https://r.example/{z}/{x}/{y}.png",
    });
    expect(createdBasemap.status).toBe(201);
    const { basemap: tiles } = (await createdBasemap.clone().json()) as { basemap: { id: string } };
    expectDocumented("createBasemap", 201, await createdBasemap.json());
    const renamedBasemap = await api(`/basemaps/${tiles.id}`, "PATCH", { attribution: "© R" });
    expectDocumented("updateBasemap", 200, await renamedBasemap.json());
    const basemapList = await api("/basemaps");
    expectDocumented("listBasemaps", 200, await basemapList.json());
    const current = (await (await api(`/maps/${map.id}`)).json()) as { map: { revision: number } };
    const view = { center: [5, 45], zoom: 6, bearing: 0, pitch: 0 };
    const withView = await api(`/maps/${map.id}`, "PUT", {
      revision: current.map.revision,
      slug: map.slug,
      title: "Public view",
      basemapId: tiles.id,
      noBasemap: false,
      view,
      layers: [],
    });
    expect(withView.status).toBe(200);
    await eventually((s) => s.mapsBySlug.get(map.slug)?.basemapId === tiles.id);
    const raster = (await (
      await app.request(`/pub/maps/${map.slug}/style.json?token=${token}`)
    ).json()) as StyleSpecification;
    expect(raster.layers.map((l) => l.type)).toEqual(["raster"]);
    expect(raster).toMatchObject({ center: [5, 45], zoom: 6 });
    expect((await api(`/basemaps/${tiles.id}`, "DELETE")).status).toBe(204);
    await eventually((s) => s.mapsBySlug.get(map.slug)?.basemapId === null);
    const fallback = (await (
      await app.request(`/pub/maps/${map.slug}/style.json?token=${token}`)
    ).json()) as StyleSpecification;
    expect(fallback.metadata).toMatchObject({ "karta:basemap": (await defaultBasemap())?.id });

    // Private: anonymous and non-admin callers see nothing; a bad token is 401.
    expect((await app.request(`/pub/maps/${map.slug}/style.json`)).status).toBe(404);
    const editor = (await tokens.issue({ sub: "u", teams: [], admin: false })).token;
    expect((await app.request(`/pub/maps/${map.slug}/style.json?token=${editor}`)).status).toBe(
      404,
    );
    expect((await app.request(`/pub/maps/${map.slug}/style.json?token=bad`)).status).toBe(401);
    expect((await app.request(`/pub/maps/nope/style.json?token=${token}`)).status).toBe(404);
  });

  describe("groups and display filters (D-174, D-175)", () => {
    const A = "aaaaaaaa-0000-4000-8000-000000000001";
    const B = "bbbbbbbb-0000-4000-8000-000000000002";
    const group = (id: string, title: string, folded = false) => ({ id, title, folded });
    const BIG = { attr: "id", op: "ge", value: 3 } as const;

    const http = () =>
      new Hono<AuthEnv>()
        .use("/api/*", async (c, next) => {
          c.set("user", ada);
          await next();
        })
        .route("/api", mapRoutes(maps))
        .route(
          "/pub",
          pubRoutes({
            catalog: cache,
            tokens,
            basemapStyles: { get: async () => undefined },
            ogcBaseUrl: `${APP}/ogc`,
            pubBaseUrl: `${APP}/pub`,
            glyphs: noBundledGlyphs,
            storage: { get: async () => null, presignGet: async () => "" },
          }),
        );
    async function put(id: string, over: Record<string, unknown>) {
      const { revision, slug, title } = await maps.get(id);
      const res = await http().request(`/api/maps/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          revision,
          slug,
          title,
          basemapId: null,
          noBasemap: true,
          view: null,
          layers: [],
          ...over,
        }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    }
    const fresh = () => maps.create({ title: "Arranged" }, ownerId);

    it("saves them, drops an empty group, answers and copies them, and a PUT without them clears", async () => {
      const map = await fresh();
      const saved = await put(map.id, {
        groups: [group(B, " Places ", true), group(A.toUpperCase(), "Empty")],
        layers: [ml(roads), ml(parks, { groupId: B, filter: BIG }), ml(zones, { groupId: B })],
      });
      expect(saved.status).toBe(200);
      expectDocumented("saveMap", 200, saved.body);
      const { map: got } = saved.body as unknown as { map: Awaited<ReturnType<typeof maps.get>> };
      expect(got.groups).toEqual([group(B, "Places", true)]);
      expect(got.layers.map((l) => [l.groupId, l.filter, l.filterProblem])).toEqual([
        [null, null, null],
        [B, BIG, null],
        [B, null, null],
      ]);
      // The list leaves them out.
      expect((await maps.list()).find((m) => m.id === map.id)).not.toHaveProperty("groups");

      const copy = await maps.duplicate(map.id, undefined, ownerId);
      expect(copy.groups).toEqual(got.groups);
      expect(copy.layers.map((l) => [l.groupId, l.filter])).toEqual(
        got.layers.map((l) => [l.groupId, l.filter]),
      );

      const cleared = await maps.replace(map.id, {
        ...got,
        groups: undefined,
        layers: [ml(roads), ml(parks)],
      });
      expect(cleared.groups).toEqual([]);
      expect(cleared.layers.map((l) => [l.groupId, l.filter])).toEqual([
        [null, null],
        [null, null],
      ]);
    });

    it("refuses an unknown or split group, and a filter that can't be used, changing nothing", async () => {
      const map = await fresh();
      const groups = [group(A, "One"), group(B, "Two")];
      const cases: [Record<string, unknown>, number, Record<string, unknown>][] = [
        [
          { groups, layers: [ml(roads, { groupId: A }), ml(parks), ml(zones, { groupId: A })] },
          422,
          { error: "group_split", groupId: A },
        ],
        [
          { layers: [ml(roads, { groupId: A })] },
          422,
          { error: "group_not_found", groupId: A, layerId: roads.id },
        ],
        [{ groups: [group(A, "One"), group(A, "Again")] }, 400, { error: "invalid_body" }],
        [{ groups: [group(A, "x".repeat(101))] }, 400, { error: "invalid_body" }],
        [{ groups: [group("a", "One")] }, 400, { error: "invalid_body" }],
        [
          { layers: [ml(parks, { filter: { attr: "nope", op: "is_null" } })] },
          422,
          { error: "invalid_filter", layerId: parks.id, path: "attr" },
        ],
        [
          { layers: [ml(parks, { filter: { attr: "name", op: "eq", value: "a\u0000" } })] },
          422,
          { error: "invalid_filter", layerId: parks.id, path: "value" },
        ],
        [
          { layers: [ml(parks, { filter: { not: { attr: "id", op: "lt", value: -1 } } })] },
          422,
          { error: "filter_not_supported", layerId: parks.id, path: "not.value" },
        ],
      ];
      for (const [over, status, expected] of cases) {
        const { status: got, body } = await put(map.id, over);
        expect([got, body.error], JSON.stringify(over)).toEqual([status, expected.error]);
        expect(body).toMatchObject(expected);
      }
      expect(await maps.get(map.id)).toMatchObject({ revision: map.revision, layers: [] });
    });

    it("refuses a filter nested too deep, also in place of one it has", async () => {
      const map = await fresh();
      const good = { attr: "name", op: "eq", value: "a" } satisfies RowRule;
      expect((await put(map.id, { layers: [ml(parks, { filter: good })] })).status).toBe(200);
      const now = await maps.get(map.id);
      let deep: RowRule = good;
      for (let i = 0; i < 20_000; i++) deep = { not: deep };
      await expect(
        maps.replace(map.id, { ...now, layers: [ml(parks, { filter: deep })] }),
      ).rejects.toMatchObject({ code: "invalid_filter" });
    });

    it("draws them in the style, and hides a layer whose filter's attribute is gone", async () => {
      const map = await fresh();
      await testDb.query(
        "superuser",
        "create table city.stops (id integer primary key, lines integer, geom geometry(Point, 4326)); grant select on city.stops to karta_app",
      );
      const stops = await registry.registerTable({
        schema: "city",
        table: "stops",
        title: "Stops",
      });
      const filter = { attr: "lines", op: "gt", value: 1 } as const;
      const layers = [ml(stops, { groupId: A, filter }), ml(roads, { groupId: A })];
      const saved = await maps.replace(map.id, {
        ...map,
        noBasemap: true,
        groups: [group(A, "Transport")],
        layers,
      });
      await maps.setVisibility(map.id, "public");
      await eventually((s) => s.mapsBySlug.get(map.slug)?.visibility === "public");
      const styleOf = async () => {
        const res = await http().request(`/pub/maps/${map.slug}/style.json`);
        const style = (await res.json()) as StyleSpecification;
        expectDocumented("getMapStyle", 200, style);
        expect(validateStyleMin(style)).toEqual([]);
        return {
          filters: Object.fromEntries(
            style.layers.map((l) => [l.id, (l as { filter?: unknown }).filter]),
          ),
          metadata: style.metadata as Record<string, unknown>,
        };
      };
      const drawn = await styleOf();
      expect(drawn.metadata["karta:groups"]).toEqual([group(A, "Transport")]);
      expect(drawn.metadata["karta:layers"]).toMatchObject([
        { slug: "stops", group: A, filtered: true },
        { slug: "roads", group: A },
      ]);
      expect((drawn.metadata["karta:layers"] as object[])[1]).not.toHaveProperty("filtered");
      expect(JSON.stringify(drawn.filters["karta:stops:circle"])).toContain('["get","lines"]');
      expect(drawn.filters["karta:roads:line"]).toBeUndefined();

      await testDb.query("superuser", "update karta.layers set attributes = $2 where id = $1", [
        stops.id,
        JSON.stringify([{ name: "id", type: "integer" }]),
      ]);
      cache.invalidate();
      await eventually((s) => s.mapsBySlug.get(map.slug)?.layers[0]?.filter === "invalid");
      expect((await styleOf()).filters["karta:stops:circle"]).toEqual(["literal", false]);
      const stale = await maps.get(map.id);
      expect(stale.layers[0]).toMatchObject({
        filter,
        filterProblem: expect.stringContaining("lines"),
      });
      // Sent back as it is, it doesn't stop a save; a new one like it does.
      const again = { ...stale, revision: saved.revision, groups: stale.groups };
      const kept = await maps.replace(map.id, { ...again, title: "Renamed" });
      expect(kept.layers[0]?.filter).toEqual(filter);
      expect(
        await failure(
          maps.replace(map.id, {
            ...again,
            revision: kept.revision,
            layers: [ml(stops, { filter: { ...filter, value: 2 } })],
          }),
        ),
      ).toBe("422 invalid_filter");
    });
  });
});
