import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBasemapService } from "../basemaps/service.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { createMapService, type MapActor, type MapService } from "../maps/service.js";
import { createLayerRegistry, type Layer, type LayerRegistry } from "../registry/layers.js";
import { fakeQueue } from "../testing/fakes.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { type CatalogueService, createCatalogueService } from "./service.js";
import { CATALOGUE_DEFAULT, createSettingsService } from "./settings.js";
import { createThumbnailService, thumbnailDropper } from "./thumbnails.js";

const USER_TABLES = `
  create schema city;
  create table city.parks (id integer primary key, name text, geom geometry(Point, 4326));
  insert into city.parks values (1, 'A', ST_SetSRID(ST_MakePoint(10, 50), 4326));
  create table city.roads (id integer primary key, geom geometry(LineString, 4326));
  insert into city.roads values (1, ST_GeomFromText('LINESTRING(10 50, 11 51)', 4326));
  create table city.zones (id integer primary key, geom geometry(Polygon, 4326));
  insert into city.zones values (1, ST_GeomFromText('POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))', 4326));
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

describe.skipIf(!adminUrl)("public catalogue (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;
  let maps: MapService;
  let catalogue: CatalogueService;
  let parks: Layer;
  let roads: Layer;
  let zones: Layer;
  let ownerId: string;
  let otherId: string;
  const objects = new Map<string, { type: string | undefined; size: number }>();
  const storage = {
    async put(key: string, body: unknown, options?: { contentType?: string }) {
      objects.set(key, { type: options?.contentType, size: (body as Uint8Array).byteLength });
      return { etag: "e" };
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async get(key: string) {
      const object = objects.get(key);
      if (!object) return null;
      return {
        status: 200 as const,
        etag: "e",
        contentLength: object.size,
        contentRange: undefined,
        contentType: object.type,
        body: new Blob([new Uint8Array(object.size)]).stream(),
        bytes: async () => new Uint8Array(object.size),
      };
    },
  };

  const actor = (id: string): MapActor => ({
    id,
    isAdmin: false,
    teamIds: [],
    unreadable: async () => [],
    key: undefined,
  });
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => "no error",
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return `${e.status} ${e.code}`;
      },
    );

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    ownerId = (await addPerson(testDb, "Ada", "editor")).id;
    otherId = (await addPerson(testDb, "Bob", "editor")).id;
    db = createDb(testDb.urlFor("karta_app"), "5s");
    registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    maps = createMapService(db);
    catalogue = createCatalogueService(db);
    parks = await registry.registerTable({ schema: "city", table: "parks", title: "City parks" });
    roads = await registry.registerTable({ schema: "city", table: "roads", title: "Roads" });
    zones = await registry.registerTable({ schema: "city", table: "zones", title: "Zones" });
    parks = await registry.update(
      parks.id,
      {
        visibility: "public",
        description: "Green 100% spaces",
        keywords: ["Nature", "Leisure"],
        contact: "gis@example.test",
      },
      null,
    );
    zones = await registry.update(
      zones.id,
      {
        visibility: "public",
        keywords: ["nature", "Planning"],
      },
      null,
    );
    // Roads stay private, with a keyword that must never show.
    roads = await registry.update(roads.id, { keywords: ["Secret"], description: "Nature" }, null);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("changes keywords and contact without a new revision", async () => {
    const before = await registry.get(parks.id);
    const after = await registry.update(parks.id, { contact: "maps@example.test" }, null);
    expect(after.revision).toBe(before.revision);
    expect(after).toMatchObject({ keywords: ["Nature", "Leisure"], contact: "maps@example.test" });
  });

  it("keeps map keywords on save and changes them alone without a new revision", async () => {
    const map = await maps.create({ title: "Town map", layerIds: [parks.id, roads.id] }, ownerId);
    expect(map).toMatchObject({ keywords: [], thumbnailUrl: null });
    const patched = await maps.update(map.id, { keywords: ["Nature", "City"] });
    expect(patched).toMatchObject({ keywords: ["Nature", "City"], revision: map.revision });
    const saved = await maps.replace(map.id, {
      revision: patched.revision,
      slug: patched.slug,
      title: "Town map",
      description: "The whole town",
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: patched.layers,
    });
    expect(saved).toMatchObject({ keywords: ["Nature", "City"], revision: map.revision + 1 });
    const withKeywords = await maps.replace(map.id, {
      revision: saved.revision,
      slug: saved.slug,
      title: "Town map",
      description: "The whole town",
      keywords: ["Nature", "Town"],
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: saved.layers,
    });
    expect(withKeywords.keywords).toEqual(["Nature", "Town"]);
    await maps.setVisibility(map.id, "public");
    await maps.create({ title: "Private plans" }, ownerId);
  });

  it("lists public maps and layers only, with filters, sort and paging", async () => {
    const all = await catalogue.search({});
    expect(all.items.map((i) => `${i.type} ${i.slug}`)).toEqual([
      // Most recently changed first: the parks' contact changed after the zones.
      "map town-map",
      "layer city-parks",
      "layer zones",
    ]);
    expect(all.total).toBe(3);
    expect(all.counts).toEqual({ maps: 1, layers: 2 });
    // The counts ignore the filters.
    expect((await catalogue.search({ q: "PARK" })).counts).toEqual({ maps: 1, layers: 2 });
    expect(all.items[0]).toMatchObject({
      title: "Town map",
      url: "/m/town-map",
      thumbnailUrl: null,
      keywords: ["Nature", "Town"],
    });
    expect(all.items[0]).not.toHaveProperty("layer");
    expect(all.items[1]).toMatchObject({
      url: "/explore/layers/city-parks",
      layer: { kind: "vector", geometryType: "Point", sourceType: "postgis_table" },
    });
    expect(new Date(all.items[0]?.updatedAt ?? "").toISOString()).toBe(all.items[0]?.updatedAt);
    // Keywords across every listed item, counted once per item, case ignored,
    // in their most common spelling.
    expect(all.keywords).toEqual([
      { keyword: "Nature", count: 3 },
      { keyword: "Leisure", count: 1 },
      { keyword: "Planning", count: 1 },
      { keyword: "Town", count: 1 },
    ]);

    const slugs = async (q: Parameters<CatalogueService["search"]>[0]) =>
      (await catalogue.search(q)).items.map((i) => i.slug);
    expect(await slugs({ q: "PARK" })).toEqual(["city-parks"]);
    expect(await slugs({ q: "whole town" })).toEqual(["town-map"]);
    expect(await slugs({ q: "plann" })).toEqual(["zones"]);
    expect(await slugs({ q: "100%" })).toEqual(["city-parks"]);
    expect(await slugs({ q: "%" })).toEqual(["city-parks"]);
    expect(await slugs({ q: "secret" })).toEqual([]);
    expect(await slugs({ q: "roads" })).toEqual([]);
    expect(await slugs({ keyword: "NATURE", type: "layer" })).toEqual(["city-parks", "zones"]);
    expect(await slugs({ keyword: "Secret" })).toEqual([]);
    expect(await slugs({ keyword: "natur" })).toEqual([]);
    expect(await slugs({ type: "map" })).toEqual(["town-map"]);
    expect(await slugs({ sort: "title" })).toEqual(["city-parks", "town-map", "zones"]);
    const page = await catalogue.search({ sort: "title", limit: 1, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.items.map((i) => i.slug)).toEqual(["town-map"]);
    expect((await catalogue.search({ offset: 10 })).items).toEqual([]);
  });

  it("answers featured items in their order, only those that are listed (D-200)", async () => {
    const { items } = await catalogue.search({});
    const byTitle = new Map(items.map((item) => [item.slug, item]));
    const town = byTitle.get("town-map");
    const zones = byTitle.get("zones");
    if (!town || !zones) throw new Error("missing");
    const hidden = await testDb.query(
      "superuser",
      "select 'map' as type, id from karta.maps where visibility <> 'public' union all select 'layer', id from karta.layers where visibility <> 'public'",
    );
    expect(hidden.rows.length).toBeGreaterThan(1);
    const refs = [zones, ...(hidden.rows as { type: "map" | "layer"; id: string }[]), town];
    expect(await catalogue.featured(refs.map(({ type, id }) => ({ type, id })))).toEqual([
      zones,
      town,
    ]);
    // An id of the other kind is nothing.
    expect(await catalogue.featured([{ type: "layer", id: town.id }])).toEqual([]);
    expect(await catalogue.featured([])).toEqual([]);
  });

  it("answers a listed layer's page, never a private one", async () => {
    const layer = await catalogue.layer("city-parks");
    expect(layer).toMatchObject({
      slug: "city-parks",
      title: "City parks",
      contact: "maps@example.test",
      kind: "vector",
      sourceType: "postgis_table",
      hasFeatures: true,
      tileEncoding: null,
      attributes: [
        { name: "id", type: "integer", label: null, description: null },
        { name: "name", type: "text", label: null, description: null },
      ],
      maps: [{ slug: "town-map", title: "Town map" }],
    });
    expect(layer?.extent?.map((v) => Math.round(v))).toEqual([10, 50, 10, 50]);
    expect((await catalogue.layer("zones"))?.maps).toEqual([]);
    expect(await catalogue.layer("roads")).toBeUndefined();
    expect(await catalogue.layer("nope")).toBeUndefined();
    expect(await catalogue.layerPage("roads")).toBeUndefined();
    expect(await catalogue.layerPage("city-parks")).toMatchObject({ title: "City parks" });
    expect(await catalogue.mapPage("town-map")).toMatchObject({
      title: "Town map",
      background: null,
    });
    expect(await catalogue.mapPage("private-plans")).toBeUndefined();
  });

  it("gives a layer's attributes in display order, with labels and descriptions (D-158)", async () => {
    // A refresh leaves the entry of a column that has gone (D-132); a save can't make one.
    await testDb.query("superuser", "update karta.layers set fields = $2 where id = $1", [
      parks.id,
      JSON.stringify([
        { name: "gone", label: "Gone" },
        { name: "name", label: "Park", description: "Its name" },
      ]),
    ]);
    expect((await catalogue.layer("city-parks"))?.attributes).toEqual([
      { name: "name", type: "text", label: "Park", description: "Its name" },
      { name: "id", type: "integer", label: null, description: null },
    ]);
    await registry.update(parks.id, { fields: [] }, null);
  });

  it("stores each thumbnail under a new key and serves it only while public", async () => {
    const thumbnails = createThumbnailService(db, storage, maps);
    const first = await thumbnails.forLayer(parks.id, "image/png", PNG, null);
    const second = await thumbnails.forLayer(parks.id, "image/png", PNG, null);
    expect(first).not.toBe(second);
    const id = second.split("/").pop() ?? "";
    expect(objects.get(`thumbnails/${id}`)).toEqual({ type: "image/png", size: PNG.byteLength });
    // The one before is deleted at once (D-196).
    expect([...objects.keys()]).toEqual([`thumbnails/${id}`]);
    expect(await catalogue.thumbnailType(id)).toBe("image/png");
    // The superseded one is no longer pointed at.
    expect(await catalogue.thumbnailType(first.split("/").pop() ?? "")).toBeUndefined();
    expect((await registry.get(parks.id)).revision).toBe(parks.revision);

    const roadsThumb = await thumbnails.forLayer(roads.id, "image/png", PNG, null);
    expect(await catalogue.thumbnailType(roadsThumb.split("/").pop() ?? "")).toBeUndefined();
    expect(await catalogue.thumbnailType("not-a-uuid")).toBeUndefined();
    expect(
      await failure(
        thumbnails.forLayer("00000000-0000-4000-8000-000000000000", "image/png", PNG, null),
      ),
    ).toBe("404 layer_not_found");

    const [map] = (await maps.list()).filter((m) => m.slug === "town-map");
    const { url: mapThumb } = await thumbnails.forMap(map?.id ?? "", "image/png", PNG, undefined);
    const after = await maps.get(map?.id ?? "");
    expect(after.thumbnailUrl).toBe(mapThumb);
    expect(after.revision).toBe(map?.revision);
    expect(await catalogue.thumbnailType(mapThumb.split("/").pop() ?? "")).toBe("image/png");
    expect((await catalogue.search({ type: "map" })).items[0]?.thumbnailUrl).toBe(mapThumb);

    // Several at once leave one, and so does one that is refused after it was stored.
    const mapId = map?.id ?? "";
    await Promise.all([1, 2, 3].map(() => thumbnails.forMap(mapId, "image/png", PNG, undefined)));
    const now = (await maps.get(mapId)).thumbnailUrl?.split("/").pop();
    const late = createThumbnailService(db, storage, {
      ...maps,
      setThumbnail: () => Promise.reject(new ApiError(403, "admin_required", "Not any more.")),
    });
    expect(await failure(late.forMap(mapId, "image/png", PNG, undefined))).toBe(
      "403 admin_required",
    );
    expect(objects.size).toBe(3);
    expect(objects.has(`thumbnails/${now}`)).toBe(true);
    // The connection broke at the commit: the picture may be the map's, so it stays.
    const unsure = createThumbnailService(db, storage, {
      ...maps,
      setThumbnail: async (...args) => {
        await maps.setThumbnail(...args);
        throw new Error("connection lost");
      },
    });
    await expect(unsure.forMap(mapId, "image/png", PNG, undefined)).rejects.toThrow("lost");
    const kept = (await maps.get(mapId)).thumbnailUrl?.split("/").pop();
    expect(objects.has(`thumbnails/${kept}`)).toBe(true);

    // Another user's private map: refused before anything is stored.
    const plans = (await maps.list()).find((m) => m.slug === "private-plans");
    const count = objects.size;
    expect(
      await failure(thumbnails.forMap(plans?.id ?? "", "image/png", PNG, actor(otherId))),
    ).toBe("404 map_not_found");
    expect(objects.size).toBe(count);
    // The owner of a private map may.
    expect(
      await failure(thumbnails.forMap(plans?.id ?? "", "image/png", PNG, actor(ownerId))),
    ).toBe("no error");
    await maps.setVisibility(plans?.id ?? "", "public");
    expect(
      await failure(thumbnails.forMap(plans?.id ?? "", "image/png", PNG, actor(ownerId))),
    ).toBe("403 make_public_required");
    await maps.setVisibility(plans?.id ?? "", "private");

    // The panel's URL serves it whatever the visibility, to whoever may read the map (D-152).
    const ownMap = await maps.get(plans?.id ?? "", actor(ownerId));
    const panelId = ownMap.panelThumbnailUrl?.split("?v=")[1];
    expect(ownMap.thumbnailUrl).toBe(`/pub/thumbnails/${panelId}`);
    expect(ownMap.panelThumbnailUrl).toBe(`/api/maps/${plans?.id}/thumbnail?v=${panelId}`);
    const image = await thumbnails.ofMap(plans?.id ?? "", actor(ownerId));
    expect(image).toMatchObject({ type: "image/png", length: PNG.byteLength });
    expect(await failure(thumbnails.ofMap(plans?.id ?? "", actor(otherId)))).toBe(
      "404 map_not_found",
    );
    const fresh = await maps.create({ title: "No picture yet" }, ownerId);
    expect(fresh.panelThumbnailUrl).toBeNull();
    expect(await thumbnails.ofMap(fresh.id, actor(ownerId))).toBeNull();
  });

  it("keeps a picture that someone chose when the editor sends its own (D-230)", async () => {
    const thumbnails = createThumbnailService(db, storage, maps);
    const { id } = await maps.create({ title: "Chosen picture" }, ownerId);
    const who = actor(ownerId);
    const idOf = (url: string | null | undefined) => url?.split("/").pop() ?? "";
    const now = async () => {
      const map = await maps.get(id, who);
      return { id: idOf(map.thumbnailUrl), chosen: map.thumbnailChosen };
    };
    expect(await now()).toEqual({ id: "", chosen: false });

    // The editor's own, one after the other: each replaces the one before.
    const auto = { automatic: true };
    const first = await thumbnails.forMap(id, "image/png", PNG, who, auto);
    expect(first).toMatchObject({ chosen: false, kept: false });
    const second = await thumbnails.forMap(id, "image/png", PNG, who, auto);
    expect(await now()).toEqual({ id: idOf(second.url), chosen: false });
    expect(objects.has(`thumbnails/${idOf(first.url)}`)).toBe(false);

    // One that someone chose replaces it, and the editor's own no longer does.
    const own = await thumbnails.forMap(id, "image/png", PNG, who);
    expect(own).toMatchObject({ chosen: true, kept: false });
    expect(objects.has(`thumbnails/${idOf(second.url)}`)).toBe(false);
    const count = objects.size;
    const later = await thumbnails.forMap(id, "image/png", PNG, who, auto);
    expect(later).toEqual({ url: own.url, chosen: true, kept: true });
    expect(await now()).toEqual({ id: idOf(own.url), chosen: true });
    // What was sent is not left in the store.
    expect(objects.size).toBe(count);
    expect(objects.has(`thumbnails/${idOf(own.url)}`)).toBe(true);
    // A save of the map changes nothing of it.
    const { revision } = await maps.get(id, who);
    await maps.update(id, { title: "Chosen picture, saved" }, who);
    expect(await now()).toEqual({ id: idOf(own.url), chosen: true });
    expect((await maps.get(id, who)).revision).toBe(revision + 1);

    // Another choice replaces the first.
    const other = await thumbnails.forMap(id, "image/png", PNG, who);
    expect(await now()).toEqual({ id: idOf(other.url), chosen: true });
    expect(objects.has(`thumbnails/${idOf(own.url)}`)).toBe(false);

    // "Back to the automatic picture": the editor's own takes its place in one step.
    const back = await thumbnails.forMap(id, "image/png", PNG, who, { ...auto, replace: true });
    expect(back).toMatchObject({ chosen: false, kept: false });
    expect(await now()).toEqual({ id: idOf(back.url), chosen: false });
    expect(objects.has(`thumbnails/${idOf(other.url)}`)).toBe(false);
    expect(objects.has(`thumbnails/${idOf(back.url)}`)).toBe(true);
    const chosenAgain = await thumbnails.forMap(id, "image/png", PNG, who);
    expect(await now()).toEqual({ id: idOf(chosenAgain.url), chosen: true });

    // Taken off: the object goes, and the editor's own is stored again.
    await thumbnails.removeFromMap(id, who);
    expect(await now()).toEqual({ id: "", chosen: false });
    expect(objects.has(`thumbnails/${idOf(chosenAgain.url)}`)).toBe(false);
    await thumbnails.removeFromMap(id, who);
    const again = await thumbnails.forMap(id, "image/png", PNG, who, auto);
    expect(again).toMatchObject({ chosen: false, kept: false });
    expect(await now()).toEqual({ id: idOf(again.url), chosen: false });
    // Not for someone who may not edit the map.
    expect(await failure(thumbnails.removeFromMap(id, actor(otherId)))).toBe("404 map_not_found");
    expect(await now()).toEqual({ id: idOf(again.url), chosen: false });
  });

  it("keeps a basemap's picture until its address changes (D-198)", async () => {
    const thumbnails = createThumbnailService(db, storage, maps);
    const tile = async () =>
      new Response("png", { headers: { "content-type": "image/png" } }) as never;
    const basemaps = createBasemapService(
      db,
      {
        style: { fetchJson: async () => Promise.reject(new Error("offline")) },
        tile: { fetch: tile },
      },
      { dropThumbnail: thumbnailDropper(storage) },
    );
    const url = "https://tiles.example.test/{z}/{x}/{y}.png";
    const { id, thumbnailUrl } = await basemaps.create({
      name: "Pictured",
      type: "raster_tiles",
      url,
    });
    expect(thumbnailUrl).toBeNull();
    expect(await thumbnails.ofBasemap(id)).toBeNull();

    const count = objects.size;
    await thumbnails.forBasemap(id, "image/png", PNG);
    const set = await thumbnails.forBasemap(id, "image/png", PNG);
    expect(set).toMatch(new RegExp(`^/api/basemaps/${id}/thumbnail\\?v=[0-9a-f-]{36}$`));
    // The one before is gone.
    expect(objects.size).toBe(count + 1);
    expect(await thumbnails.ofBasemap(id)).toMatchObject({ type: "image/png" });

    expect((await basemaps.update(id, { name: "Renamed" })).thumbnailUrl).toBe(set);
    expect((await basemaps.list()).find((b) => b.id === id)).toMatchObject({ thumbnailUrl: set });
    expect((await basemaps.update(id, { url: `${url}?v=2` })).thumbnailUrl).toBeNull();
    expect(objects.size).toBe(count);

    await thumbnails.forBasemap(id, "image/png", PNG);
    await basemaps.remove(id);
    expect(objects.size).toBe(count);
    for (const gone of [id, "nope"]) {
      expect(await failure(thumbnails.forBasemap(gone, "image/png", PNG))).toBe(
        "404 basemap_not_found",
      );
      expect(await failure(thumbnails.ofBasemap(gone))).toBe("404 basemap_not_found");
    }
    expect(objects.size).toBe(count);
  });

  it("lists the same items in the sitemap and the counts", async () => {
    expect((await catalogue.sitemap()).map((e) => `${e.type} ${e.slug}`)).toEqual([
      "layer city-parks",
      "layer zones",
      "map town-map",
    ]);
    expect(await catalogue.publicCounts()).toEqual({ maps: 1, layers: 2 });
  });

  it("keeps the setting off until changed, merging changes into one row", async () => {
    const settings = createSettingsService(db);
    const elsewhere = createSettingsService(db, { ttlMs: 0 });
    expect(await settings.catalogue()).toEqual(CATALOGUE_DEFAULT);
    expect(await settings.updateCatalogue({ title: "Open data", accent: "#ffee00" })).toEqual({
      ...CATALOGUE_DEFAULT,
      title: "Open data",
      accent: "#ffee00",
    });
    expect(await settings.updateCatalogue({ enabled: true, intro: "Hello" })).toMatchObject({
      enabled: true,
      title: "Open data",
      accent: "#ffee00",
      intro: "Hello",
    });
    expect(await settings.catalogue()).toMatchObject({ enabled: true });
    expect(await elsewhere.catalogue()).toMatchObject({
      enabled: true,
      title: "Open data",
      intro: "Hello",
    });
    await settings.updateCatalogue({ title: null, enabled: false });
    expect(await elsewhere.catalogue()).toMatchObject({
      enabled: false,
      title: null,
      intro: "Hello",
    });
    const rows = await testDb.query("superuser", "select key from karta.instance_settings");
    expect(rows.rows).toEqual([{ key: "catalogue" }]);
  });
});
