import { randomUUID } from "node:crypto";
import type { MapDesign } from "@karta/job-types/map-design";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import {
  addUploadLayer,
  givePermission,
  TEST_APP_URL,
  type TestApiOptions,
  testApi,
} from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { mapImageKey } from "./images.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

const withPicture = (image: string | null, href?: string): MapDesign => ({
  version: 1,
  panels: [
    {
      id: "p1",
      place: "top-left",
      blocks: [
        { id: "b1", type: "title" },
        { id: "b2", type: "picture", image, ...(href ? { href } : {}) },
      ],
    },
  ],
});

describe.skipIf(!adminUrl)("a map's design and its pictures (D-202, D-203)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  const options: TestApiOptions = {};
  let ed: string;
  let vic: string;
  let team: TestTeam;

  async function ask(method: string, path: string, person: string | null, body?: unknown) {
    const bytes = body instanceof Uint8Array;
    const res = await api.app.request(path, {
      method,
      headers: {
        origin: TEST_APP_URL,
        ...(person ? { "x-test-user": person } : {}),
        "content-type": bytes ? "image/png" : "application/json",
      },
      ...(body === undefined ? {} : { body: bytes ? body : JSON.stringify(body) }),
    });
    const json = res.headers.get("content-type")?.includes("json");
    // biome-ignore lint/suspicious/noExplicitAny: answers of many shapes.
    return { status: res.status, body: (json ? await res.json() : await res.text()) as any };
  }
  const newMap = async () => (await ask("POST", "/api/maps", ed, { title: "City" })).body.map;
  // biome-ignore lint/suspicious/noExplicitAny: a map as the API gives it.
  const save = (map: any, changes: Record<string, unknown>) =>
    ask("PUT", `/api/maps/${map.id}`, ed, { ...map, ...changes });
  const send = async (id: string, person = ed) =>
    ask("POST", `/api/maps/${id}/images`, person, PNG);

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    team = await addTeam(testDb, "Readers");
    ed = (await addPerson(testDb, "Ed", "editor", [team])).id;
    vic = (await addPerson(testDb, "Vic", "editor", [team])).id;
    db = createDb(testDb.urlFor("karta_app"), "5s");
    api = testApi(db, options);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("is saved, kept by a save without it, copied and taken off", async () => {
    const map = await newMap();
    expect(map.design).toBeNull();
    const design = withPicture(null);
    const saved = (await save(map, { design })).body.map;
    expect(saved.design).toEqual(design);
    const { design: _, ...without } = saved;
    const kept = (await save(without, {})).body.map;
    expect(kept.design).toEqual(design);
    const copy = await ask("POST", `/api/maps/${map.id}/duplicate`, ed);
    expect(copy.body.map.design).toEqual(design);
    expect((await ask("GET", "/api/maps", ed)).body.maps[0]).not.toHaveProperty("design");
    expect((await save(kept, { design: null })).body.map.design).toBeNull();
  });

  it("refuses unknown keys, repeated ids, too much, and addresses that run code", async () => {
    const map = await newMap();
    const [panel] = withPicture(null).panels ?? [];
    const refused = [
      { version: 2, panels: [] },
      { ...withPicture(null), extra: 1 },
      { version: 1, panels: [panel, panel] },
      {
        version: 1,
        panels: Array.from({ length: 21 }, (_, n) => ({ ...panel, id: `x${n}`, blocks: [] })),
      },
      withPicture("../../etc/passwd.png"),
      withPicture(null, "javascript:alert(1)"),
      withPicture(null, " JavaScript:alert(1)"),
      withPicture(null, "//elsewhere.example"),
      withPicture(null, "#javascript:alert(1)"),
    ];
    for (const design of refused) {
      expect(await save(map, { design })).toMatchObject({
        status: 400,
        body: { error: "invalid_body" },
      });
    }
    for (const [revision, href] of [
      [1, "https://example.org/a"],
      [2, '#filter={"a":["b"]}'],
    ] as const) {
      const { status } = await save(map, { revision, design: withPicture(null, href) });
      expect(status, href).toBe(200);
    }
  });

  it("keeps a chart's own colours, and refuses two for one value (D-233)", async () => {
    const map = await newMap();
    const withColors = (values: (string | number | null)[]): MapDesign => ({
      version: 1,
      panels: [
        {
          id: "p1",
          place: "left",
          blocks: [
            {
              id: "c1",
              type: "chart",
              form: "bars",
              layer: "00000000-0000-4000-8000-000000000000",
              field: "kind",
              color: "#112233",
              colors: values.map((value) => ({ value, color: "#445566" })),
            },
          ],
        },
      ],
    });
    // The marker for a layer that isn't there: what matters is that the design is taken.
    expect((await save(map, { design: withColors(["a", 2, null]) })).status).toBe(200);
    const stored = await testDb.query("superuser", "select design from karta.maps where id = $1", [
      map.id,
    ]);
    expect(JSON.stringify(stored)).toContain('"value":null');
    expect(await save(map, { design: withColors(["2", 2]) })).toMatchObject({ status: 400 });
  });

  it("shows a picture to the readers of the saved map, and before that to its editors", async () => {
    const map = await newMap();
    expect((await send(map.id, vic)).status).toBe(404);
    const { image } = (await send(map.id)).body;
    const own = `/api/maps/${map.id}/images/${image}`;
    expect((await ask("GET", own, ed)).status).toBe(200);
    expect((await ask("GET", own, vic)).status).toBe(404);
    const pub = `/pub/maps/${map.slug}/images/${image}`;
    expect((await api.app.request(pub)).status).toBe(404);
    await save(map, { design: withPicture(image), noBasemap: true });
    // Private still: no answer that tells anything.
    expect((await api.app.request(pub)).status).toBe(404);
    await testDb.query("superuser", "update karta.maps set visibility = 'public' where id = $1", [
      map.id,
    ]);
    const answer = await api.app.request(pub);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("image/png");
    // Vic reads a public map, and its saved pictures, but not one just sent.
    expect((await ask("GET", own, vic)).status).toBe(200);
    const unsaved = (await send(map.id)).body.image;
    expect((await ask("GET", `/api/maps/${map.id}/images/${unsaved}`, vic)).status).toBe(404);
    const { body: style } = await ask("GET", `/pub/maps/${map.slug}/style.json`, null);
    expect(style.metadata["karta:design"]).toEqual(withPicture(image));
    expect(style.metadata["karta:images"]).toMatch(new RegExp(`/pub/maps/${map.slug}/images/$`));
  });

  it("tells the numbers of its page to whoever reads the map, and no others (D-211)", async () => {
    const { id: layerId } = await addUploadLayer(testDb);
    const { id: hidden } = await addUploadLayer(testDb);
    for (const id of [layerId, hidden]) await givePermission(testDb, team.id, id, ["read"]);
    const map = await newMap();
    const number = (id: string, layer: string) => ({ id, type: "number", layer });
    const regions = { id: "f", type: "filter", form: "values", field: "region", layer: layerId };
    const blocks = [number("n", layerId), number("h", hidden), regions];
    const design = { version: 1, panels: [{ id: "p", place: "left", blocks }] };
    const layers = [layerId, hidden].map((id) => ({
      layerId: id,
      styleId: null,
      visible: true,
      opacity: 1,
      filter: null,
    }));
    const saved = await save(map, { design, layers, noBasemap: true });
    expect(saved.status).toBe(200);
    // Before a block is saved, its editors ask with the block itself.
    const block = { ...regions, id: "new" };
    const asking = `/api/maps/${map.id}/block-data`;
    expect(await ask("POST", asking, ed, { block, filter: null })).toMatchObject({
      status: 200,
      body: { kind: "parts", rows: 2 },
    });
    const filter = { attr: "region", op: "eq", value: "West" };
    expect((await ask("POST", asking, ed, { block, filter })).body.rows).toBe(1);
    expect((await ask("POST", asking, vic, { block, filter: null })).status).toBe(404);
    const foreign = await addUploadLayer(testDb);
    expect(
      await ask("POST", asking, ed, { block: number("x", foreign.id), filter: null }),
    ).toMatchObject({ status: 404, body: { error: "block_not_found" } });

    const at = `/pub/maps/${map.slug}/data`;
    expect(await ask("GET", `${at}/n`, null)).toMatchObject({ status: 404 });
    await testDb.query("superuser", "update karta.maps set visibility = 'public' where id = $1", [
      map.id,
    ]);
    await testDb.query("superuser", "update karta.layers set visibility = 'public' where id = $1", [
      layerId,
    ]);
    const numbers = async (query = "") => (await ask("GET", `${at}/n${query}`, null)).body;
    expect(await numbers()).toMatchObject({ kind: "number", value: 2 });
    expect(await numbers("?bbox=13.405,52,14,53")).toMatchObject({ value: 1 });
    const west = encodeURIComponent('{"f":{"in":["West"]}}');
    expect(await numbers(`?filters=${west}`)).toMatchObject({ value: 1 });
    expect(
      await ask("GET", `${at}/n?filters=%7B%22x%22:%7B%22on%22:true%7D%7D`, null),
    ).toMatchObject({
      status: 400,
      body: { error: "invalid_filter" },
    });
    expect(await ask("GET", `${at}/n?bbox=1,2`, null)).toMatchObject({
      body: { error: "invalid_query" },
    });
    // One of a layer that visitors can't read is as if it weren't there.
    for (const id of ["h", "other"]) {
      expect(await ask("GET", `${at}/${id}`, null)).toMatchObject({
        status: 404,
        body: { error: "block_not_found" },
      });
    }
    // What the browser needs to filter the map is there for the layers on the page.
    const { body: style } = await ask("GET", `/pub/maps/${map.slug}/style.json`, null);
    expect(style.metadata["karta:filterFields"][layerId]).toMatchObject({ kind: "vector" });
    expect(JSON.stringify(style)).not.toContain(hidden);
  });

  it("gives the uploaded fonts its texts use to whoever reads the map (D-204)", async () => {
    const {
      rows: [font],
    } = await testDb.query(
      "superuser",
      `insert into karta.fonts (filename, source_key, storage_prefix, name, status)
       values ('a.otf', 'fonts/a/source.otf', 'fonts/a/b', 'Own', 'ready') returning id`,
    );
    await api.storage.put("fonts/a/source.otf", PNG);
    expect((await ask("GET", `/api/fonts/${font.id}/file`, vic)).status).toBe(200);
    const map = await newMap();
    const pub = `/pub/maps/${map.slug}/fonts/${font.id}`;
    const uses = { look: { font: `upload:${font.id}` } };
    const saved = await save(map, { design: { version: 1, ...uses }, noBasemap: true });
    expect(saved.status).toBe(200);
    expect((await api.app.request(pub)).status).toBe(404);
    await testDb.query("superuser", "update karta.maps set visibility = 'public' where id = $1", [
      map.id,
    ]);
    // One that the design doesn't use stays out of reach.
    expect((await api.app.request(pub.replace(font.id, randomUUID()))).status).toBe(404);
    const answer = await api.app.request(pub);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("font/otf");
  });

  it("says what a click and the pointer do on a layer (D-206)", async () => {
    const { id: layerId } = await addUploadLayer(testDb);
    await givePermission(testDb, team.id, layerId, ["read"]);
    const map = await newMap();
    const interaction = { click: "side", text: "**{name}**", hover: "label" };
    const layer = {
      layerId,
      styleId: null,
      visible: true,
      opacity: 1,
      groupId: null,
      filter: null,
      interaction,
    };
    const saved = await save(map, { layers: [layer], noBasemap: true });
    expect(saved.body.map.layers[0].interaction).toEqual(interaction);
    const copy = await ask("POST", `/api/maps/${map.id}/duplicate`, ed);
    expect(copy.body.map.layers[0].interaction).toEqual(interaction);
    const wrong = { ...layer, interaction: { click: "explode" } };
    expect((await save(saved.body.map, { layers: [wrong] })).status).toBe(400);
  });

  it("keeps a style of the map's own, checked like a layer's (D-205)", async () => {
    const { id: layerId } = await addUploadLayer(testDb);
    await givePermission(testDb, team.id, layerId, ["read"]);
    const map = await newMap();
    const style = {
      layers: [{ id: "own", type: "fill", paint: { "fill-color": "#123456" } }],
      metadata: { "karta:legend": {} },
    };
    const layer = { layerId, styleId: null, visible: true, opacity: 1, style, below: "names" };
    const saved = await save(map, { layers: [layer], noBasemap: true });
    expect(saved.status).toBe(200);
    expect(saved.body.map.layers[0]).toMatchObject({ style, below: "names" });
    // The layer has none more.
    const styles = await ask("GET", `/api/layers/${layerId}/styles`, ed);
    expect(JSON.stringify(styles.body)).not.toContain("#123456");
    const copy = await ask("POST", `/api/maps/${map.id}/duplicate`, ed);
    expect(copy.body.map.layers[0]).toMatchObject({ style, below: "names" });

    const wrong = { ...layer, style: { layers: [{ id: "x", type: "fill", paint: { a: 1 } }] } };
    const refused = await save(saved.body.map, { layers: [wrong] });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: "invalid_style", layerId });
    expect(refused.body.message).toMatch(/^The style of “.+”: /);
    expect((await save(saved.body.map, { layers: [{ ...layer, below: "roads" }] })).status).toBe(
      400,
    );
  });

  it("saves a page and a style that read fields the layer lacks, and names them (D-237)", async () => {
    const { id: layerId } = await addUploadLayer(testDb);
    await givePermission(testDb, team.id, layerId, ["read"]);
    const map = await newMap();
    const style = { layers: [{ id: "own", type: "fill", filter: ["has", "colour"] }] };
    const layer = { layerId, styleId: null, visible: true, opacity: 1, style };
    const block = { id: "c", type: "chart", layer: layerId, form: "bars", field: "canton" };
    const design = { version: 1, panels: [{ id: "p", place: "left", blocks: [block] }] };
    const saved = await save(map, { layers: [layer], noBasemap: true, design });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.warnings).toEqual([
      expect.stringMatching(/^“.+” has no fields “canton”, “colour”\./),
    ]);
    const plain = await save(saved.body.map, {
      layers: [{ ...layer, style: null }],
      design: null,
    });
    expect(plain.body.warnings).toEqual([]);
  });

  it("takes 100 layers with a style of their own, and says when a map is too large", async () => {
    const map = await newMap();
    const layers = [];
    for (let i = 0; i < 100; i++) {
      const { id: layerId } = await addUploadLayer(testDb);
      await givePermission(testDb, team.id, layerId, ["read"]);
      const color = `#${String(i).padStart(6, "0")}`;
      const cases = Array.from({ length: 50 }, (_, n) => [`value ${n}`, color]).flat();
      const paint = { "fill-color": ["match", ["get", "name"], ...cases, "#ffffff"] };
      const style = { layers: [{ id: "own", type: "fill", paint }] };
      layers.push({ layerId, styleId: null, visible: true, opacity: 1, style, below: "names" });
    }
    const saved = await save(map, { layers, noBasemap: true });
    expect(saved.status).toBe(200);
    expect(saved.body.map.layers.map((l: { style: unknown }) => l.style)).toEqual(
      layers.map((l) => l.style),
    );
    const metadata = { note: "x".repeat(1024 * 1024) };
    const huge = { ...layers[0], style: { layers: [], metadata } };
    const refused = await save(saved.body.map, { layers: [huge] });
    expect(refused.status).toBe(413);
    expect(refused.body.message).toBe("The map is larger than 1 MB.");
  });

  it("refuses other files, too many, and one without room", async () => {
    const map = await newMap();
    const url = `/api/maps/${map.id}/images`;
    expect((await ask("POST", url, ed, new Uint8Array([1, 2, 3]))).body.error).toBe(
      "invalid_image",
    );
    expect((await ask("POST", url, ed, new Uint8Array(2 * 1024 * 1024 + 1))).status).toBe(413);
    options.userStorageMaxBytes = 5;
    expect((await send(map.id)).body.error).toBe("storage_limit");
    options.userStorageMaxBytes = undefined;
    // The installation's limit (D-263) holds for the picture too.
    options.storageMaxBytes = 1;
    expect((await send(map.id)).body.error).toBe("installation_storage_limit");
    options.storageMaxBytes = undefined;
    await testDb.query(
      "superuser",
      `insert into karta.map_images (name, map_id, size)
       select gen_random_uuid() || '.png', $1, 1 from generate_series(1, 60)`,
      [map.id],
    );
    expect((await send(map.id)).body.error).toBe("too_many_images");
  });

  it("deletes what nothing names for a day, and keeps what a copy or a draft names", async () => {
    const map = await newMap();
    const [used, drafted, unused] = [
      (await send(map.id)).body.image,
      (await send(map.id)).body.image,
      (await send(map.id)).body.image,
    ];
    const saved = (await save(map, { design: withPicture(used) })).body.map;
    const copy = (await ask("POST", `/api/maps/${map.id}/duplicate`, ed)).body.map;
    await save(saved, { design: null });
    const { id, revision, ...doc } = copy;
    const draft = await ask("PUT", `/api/maps/${id}/draft`, ed, {
      version: null,
      baseRevision: revision,
      doc: {
        slug: doc.slug,
        title: doc.title,
        description: null,
        keywords: [],
        basemapId: null,
        noBasemap: false,
        view: null,
        layers: [],
        groups: [],
        design: withPicture(drafted),
      },
    });
    expect(draft.status).toBe(200);
    const has = async (name: string) => (await api.storage.get(mapImageKey(name))) !== null;
    await api.mapImages.deleteUnused();
    expect(await has(unused)).toBe(true);
    await testDb.query(
      "superuser",
      "update karta.map_images set unused_since = unused_since - interval '25 hours'",
    );
    await api.mapImages.deleteUnused();
    expect(await Promise.all([used, drafted, unused].map(has))).toEqual([true, true, false]);
  });
});
