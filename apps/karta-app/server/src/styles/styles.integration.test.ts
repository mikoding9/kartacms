import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatalogCache, loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { createLayerRegistry, type Layer, type LayerRegistry } from "../registry/layers.js";
import { layerPresenter } from "../routes/layers.js";
import { styleRoutes } from "../routes/styles.js";
import { asUser } from "../testing/as-user.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createStyleService, type StyleService } from "./service.js";

/** The user's data: 10 parks with known areas, two with no area, one with no kind. */
const USER_TABLES = `
  create schema city;
  create table city.parks (
    id integer primary key,
    name text,
    kind text,
    area double precision,
    visitors bigint,
    rating numeric(3,1),
    geom geometry(Point, 4326) not null
  );
  insert into city.parks
    select i, 'Park ' || i,
      case when i = 12 then null when i % 3 = 0 then 'forest' else 'garden' end,
      case when i <= 10 then i * 10 else null end,
      i * 100, (i % 5)::numeric,
      ST_SetSRID(ST_MakePoint(10 + i * 0.01, 50), 4326)
    from generate_series(1, 12) i;
  insert into city.parks values (13, 'Odd', 'garden', 'NaN', 0, 1, ST_SetSRID(ST_MakePoint(10, 50), 4326));
  create view city.slow_parks as
    select id, name, geom, (pg_sleep(0.1)::text || id::text) as slow from city.parks;
  grant usage on schema city to karta_app;
  grant select on city.parks, city.slow_parks to karta_app;
`;

const PUB = "http://maps.example.test/pub";

describe.skipIf(!adminUrl)("style service (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let impatientDb: Db;
  let registry: LayerRegistry;
  let styles: StyleService;
  let cache: CatalogCache;
  let parks: Layer;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    impatientDb = createDb(testDb.urlFor("karta_app"), "300ms");
    registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    styles = createStyleService(db, { pubBaseUrl: PUB });
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
    parks = await registry.registerTable({ schema: "city", table: "parks", title: "Parks" });
  });
  afterAll(async () => {
    await cache?.stop();
    await db?.$client.end();
    await impatientDb?.$client.end();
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
  async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const v = await read();
      if (ok(v) || Date.now() > deadline) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const revision = async () =>
    Number(
      (
        await testDb.query("karta_app", "select revision from karta.layers where id = $1", [
          parks.id,
        ])
      ).rows[0].revision,
    );

  it("creates, copies, renames, edits, makes default and deletes styles", async () => {
    const before = await revision();
    const [starting] = await styles.list(parks.id);
    expect(starting).toMatchObject({ name: "Default", isDefault: true, layerId: parks.id });

    // A new style starts from the starting style for the geometry type.
    const fresh = await styles.create(parks.id, { name: "  Plain " }, null);
    expect(fresh).toMatchObject({ name: "Plain", isDefault: false });
    expect((fresh.spec as { layers: { type: string }[] }).layers[0]?.type).toBe("circle");

    const spec = {
      layers: [
        { id: "dot", type: "circle", paint: { "circle-color": "#f00" } },
        {
          id: "label",
          type: "symbol",
          layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] },
        },
      ],
      metadata: { "karta:editor": { mode: "simple", color: "#f00" } },
    };
    const custom = await styles.create(parks.id, { name: "Red", spec }, null);
    expect(custom.spec).toEqual(spec); // metadata is kept (D-062)
    const copy = await styles.create(parks.id, { name: "Red copy", copyFrom: custom.id }, null);
    expect(copy.spec).toEqual(spec);

    expect((await styles.list(parks.id)).map((s) => s.name)).toEqual([
      "Default",
      "Plain",
      "Red",
      "Red copy",
    ]);

    const renamed = await styles.update(parks.id, copy.id, { name: "Blue" }, null);
    expect(renamed.name).toBe("Blue");
    const edited = await styles.update(
      parks.id,
      copy.id,
      {
        spec: { layers: [{ id: "dot", type: "circle", paint: { "circle-color": "#00f" } }] },
      },
      null,
    );
    expect(edited.spec).toEqual({
      layers: [{ id: "dot", type: "circle", paint: { "circle-color": "#00f" } }],
    });
    expect(edited.updatedAt.getTime()).toBeGreaterThanOrEqual(renamed.updatedAt.getTime());

    const layer = await styles.setDefault(parks.id, custom.id, null);
    expect(layer.defaultStyleId).toBe(custom.id);
    expect((await styles.list(parks.id)).map((s) => [s.name, s.isDefault])).toEqual([
      ["Red", true],
      ["Blue", false],
      ["Default", false],
      ["Plain", false],
    ]);

    expect(await failure(styles.remove(parks.id, custom.id, null))).toBe("409 style_is_default");
    await styles.remove(parks.id, starting?.id ?? "", null);
    expect(await failure(styles.get(parks.id, starting?.id ?? ""))).toBe("404 style_not_found");

    // Styles never bump the revision: tiles do not change (D-062).
    expect(await revision()).toBe(before);
  });

  it("checks names and specs", async () => {
    const [first] = await styles.list(parks.id);
    const name = first?.name ?? "";
    expect(await failure(styles.create(parks.id, { name }, null))).toBe("409 style_name_taken");
    expect(await failure(styles.create(parks.id, { name: name.toUpperCase() }, null))).toBe(
      "409 style_name_taken",
    );
    expect(await failure(styles.create(parks.id, { name: "" }, null))).toBe("400 invalid_body");
    expect(await failure(styles.create(parks.id, { name: "x".repeat(101) }, null))).toBe(
      "400 invalid_body",
    );
    const other = await styles.create(parks.id, { name: "Other" }, null);
    expect(await failure(styles.update(parks.id, other.id, { name }, null))).toBe(
      "409 style_name_taken",
    );
    // Renaming to its own name is fine.
    expect((await styles.update(parks.id, other.id, { name: "Other" }, null)).name).toBe("Other");

    const bad = await styles
      .create(
        parks.id,
        {
          name: "Bad",
          spec: { layers: [{ id: "a", type: "fill", source: "x", paint: { "fill-color": 1 } }] },
        },
        null,
      )
      .catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(ApiError);
    expect((bad as ApiError).code).toBe("invalid_style");
    expect((bad as ApiError).status).toBe(422);
    expect((bad as ApiError).message).toContain("layers[0].source: not allowed");
    const badPaint = await styles
      .update(
        parks.id,
        other.id,
        {
          spec: { layers: [{ id: "a", type: "fill", paint: { "fill-color": 1 } }] },
        },
        null,
      )
      .catch((e: unknown) => e as ApiError);
    expect((badPaint as ApiError).message).toContain("layers[0].paint.fill-color: color expected");

    expect(await failure(styles.create(parks.id, { name: "C", copyFrom: "nope" }, null))).toBe(
      "422 style_not_found",
    );
    expect(
      await failure(styles.create(parks.id, { name: "C", spec: {}, copyFrom: other.id }, null)),
    ).toBe("400 invalid_body");
    expect(await failure(styles.list("00000000-0000-4000-8000-000000000000"))).toBe(
      "404 layer_not_found",
    );
    expect(await failure(styles.list("not-a-uuid"))).toBe("404 layer_not_found");
  });

  it("saves a style that reads a field the layer lacks, and says so (D-237)", async () => {
    const reading = (field: string) => ({
      layers: [{ id: "dot", type: "circle", paint: { "circle-radius": ["get", field] } }],
    });
    const wrong = await styles.create(parks.id, { name: "Typo", spec: reading("Id") }, null);
    expect(wrong.warnings).toEqual([expect.stringMatching(/^The layer has no field “Id”\./)]);
    // A new name alone says it too: the style is as wrong as before.
    const renamed = await styles.update(parks.id, wrong.id, { name: "Typo 2" }, null);
    expect(renamed.warnings).toHaveLength(1);
    const [column] = (await registry.get(parks.id)).attributes;
    const right = await styles.update(
      parks.id,
      wrong.id,
      { spec: reading(column?.name ?? "") },
      null,
    );
    expect(right.warnings).toEqual([]);
    await styles.remove(parks.id, wrong.id, null);
  });

  it("keeps the legend settings through saves and copies (D-161)", async () => {
    const before = await revision();
    const legend = { title: "Kind", labels: { "value:garden": "Gardens", other: "Other" } };
    const layers = [{ id: "dot", type: "circle", paint: { "circle-color": "#f00" } }];
    // As the visual editor saves it, then as the JSON editor does.
    const visual = {
      layers,
      metadata: { "karta:editor": { mode: "simple" }, "karta:legend": legend },
    };
    const json = { layers, metadata: { "karta:legend": legend } };
    const style = await styles.create(parks.id, { name: "Legend", spec: visual }, null);
    expect((await styles.get(parks.id, style.id)).spec).toEqual(visual);
    await styles.update(parks.id, style.id, { spec: json }, null);
    await styles.update(parks.id, style.id, { name: "Legend, renamed" }, null);
    expect((await styles.get(parks.id, style.id)).spec).toEqual(json);
    const copy = await styles.create(parks.id, { name: "Legend copy", copyFrom: style.id }, null);
    expect(copy.spec).toEqual(json);

    const bad = await styles
      .update(
        parks.id,
        style.id,
        {
          spec: { layers, metadata: { "karta:legend": { labels: { single: "A" } } } },
        },
        null,
      )
      .catch((e: unknown) => e as ApiError);
    expect(bad).toMatchObject({ status: 422, code: "invalid_style" });
    expect((bad as ApiError).message).toContain(
      "metadata.karta:legend.labels.single: not a row key",
    );
    expect((await styles.get(parks.id, style.id)).spec).toEqual(json);

    const snapshot = await eventually(
      () => cache.current(),
      (s) => (s.stylesByLayer.get(parks.id) ?? []).some((st) => st.id === copy.id),
    );
    const cached = snapshot.stylesByLayer.get(parks.id)?.find((s) => s.id === copy.id);
    expect(cached?.spec).toEqual(json);
    expect(await revision()).toBe(before);
    await styles.remove(parks.id, copy.id, null);
    await styles.remove(parks.id, style.id, null);
  });

  it("reaches the catalog cache through NOTIFY", async () => {
    const created = await styles.create(
      parks.id,
      {
        name: "Cached",
        spec: { layers: [{ id: "c", type: "circle" }], metadata: { "karta:editor": { a: 1 } } },
      },
      null,
    );
    const snapshot = await eventually(
      () => cache.current(),
      (s) => (s.stylesByLayer.get(parks.id) ?? []).some((st) => st.id === created.id),
    );
    const cached = snapshot.stylesByLayer.get(parks.id) ?? [];
    expect(cached.find((s) => s.id === created.id)?.spec.metadata).toEqual({
      "karta:editor": { a: 1 },
    });
    // The default comes first.
    const layer = await registry.get(parks.id);
    expect(cached[0]?.id).toBe(layer.defaultStyleId);

    await styles.setDefault(parks.id, created.id, null);
    const after = await eventually(
      () => cache.current(),
      (s) => s.stylesByLayer.get(parks.id)?.[0]?.id === created.id,
    );
    expect(after.defaultStyles.get(parks.id)?.layers[0]?.id).toBe("c");
  });

  it("gives the editor the common values and class breaks of an attribute", async () => {
    const area = await styles.attributeStats(parks.id, "area", 5);
    expect(area.attribute).toEqual({ name: "area", type: "double precision" });
    expect(area.count).toBe(13);
    expect(area.nulls).toBe(2);
    expect(area.values).toHaveLength(11); // ten areas and NaN, never null
    // NaN is left out of the numbers.
    expect(area.numeric).toEqual({
      min: 10,
      max: 100,
      breaks: { equalInterval: [28, 46, 64, 82], quantile: [20, 40, 60, 80] },
    });

    const kind = await styles.attributeStats(parks.id, "kind", 5);
    expect(kind).toMatchObject({ count: 13, nulls: 1 });
    expect(kind.values).toEqual([
      { value: "garden", count: 9 },
      { value: "forest", count: 3 },
    ]);
    expect(kind.numeric).toBeUndefined();

    const visitors = await styles.attributeStats(parks.id, "visitors", 2);
    expect(visitors.numeric).toEqual({
      min: 0,
      max: 1200,
      breaks: { equalInterval: [600], quantile: [600] },
    });
    expect(visitors.values[0]).toEqual({ value: 0, count: 1 }); // all once: by value

    const rating = await styles.attributeStats(parks.id, "rating", 3);
    expect(rating.attribute.type).toBe("numeric(3,1)");
    expect(rating.numeric?.breaks.quantile).toHaveLength(2);

    expect(await failure(styles.attributeStats(parks.id, "geom", 5))).toBe(
      "404 attribute_not_found",
    );
    expect(await failure(styles.attributeStats(parks.id, "nope", 5))).toBe(
      "404 attribute_not_found",
    );
  });

  it("answers 503 stats_timed_out when statement_timeout cancels the query", async () => {
    const slow = await registry.registerTable({
      schema: "city",
      table: "slow_parks",
      primaryKey: "id",
    });
    const impatient = createStyleService(impatientDb, { pubBaseUrl: PUB });
    expect(await failure(impatient.attributeStats(slow.id, "slow", 5))).toBe("503 stats_timed_out");
  });

  it("answers the style API as the reference describes (D-109)", async () => {
    const api = asUser(
      await addPerson(testDb, "Ada", "admin"),
      styleRoutes(styles, layerPresenter(registry)),
    );
    const base = `/layers/${parks.id}`;
    const listed = (await api(`${base}/styles`)).body as {
      styles: { id: string; isDefault: boolean }[];
    };
    expectDocumented("listStyles", 200, listed);
    const before = listed.styles.find((st) => st.isDefault)?.id;
    const created = await api(`${base}/styles`, "POST", { name: "For the reference" });
    expect(created.status).toBe(201);
    expectDocumented("createStyle", 201, created.body);
    const id = (created.body as { style: { id: string } }).style.id;
    expectDocumented("getStyle", 200, (await api(`${base}/styles/${id}`)).body);
    const renamed = await api(`${base}/styles/${id}`, "PATCH", { name: "Reference" });
    expect(renamed.status).toBe(200);
    expectDocumented("updateStyle", 200, renamed.body);
    const made = await api(`${base}/styles/${id}/default`, "POST");
    expect(made.status).toBe(200);
    expectDocumented("setDefaultStyle", 200, made.body);
    expect((await api(`${base}/styles/${before}/default`, "POST")).status).toBe(200);
    expect((await api(`${base}/styles/${id}`, "DELETE")).status).toBe(204);

    for (const attribute of ["area", "kind"]) {
      const stats = await api(`${base}/attributes/${attribute}/stats?classes=4`);
      expect(stats.status).toBe(200);
      expectDocumented("getAttributeStats", 200, stats.body);
    }
  });
});
