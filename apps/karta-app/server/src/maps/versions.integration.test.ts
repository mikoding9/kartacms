/** Versions of maps (D-217): when one is kept, what a restore brings back, and the clean-up. */
import type { MapDesign } from "@karta/job-types/map-design";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { mapImageKey } from "./images.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const RULE = { attr: "region", op: "eq", value: "West" };
const GROUP = "7b3f0a52-6f0e-4b0e-9a55-1f0a3c1d2e3f";
const OWN_STYLE = {
  layers: [{ id: "own", type: "circle", paint: { "circle-color": "#123456" } }],
};
const withPicture = (image: string | null): MapDesign => ({
  version: 1,
  panels: [{ id: "p1", place: "top-left", blocks: [{ id: "b1", type: "picture", image }] }],
});

describe.skipIf(!adminUrl)("versions of maps (D-217)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let team: TestTeam;
  let ada: string;
  let ed: string;
  let layer: string;

  const sql = (text: string, values: unknown[] = []) => testDb.query("superuser", text, values);

  async function ask(method: string, path: string, person: string, body?: unknown) {
    const bytes = body instanceof Uint8Array;
    const res = await api.app.request(path, {
      method,
      headers: {
        origin: TEST_APP_URL,
        "x-test-user": person,
        "content-type": bytes ? "image/png" : "application/json",
      },
      ...(body === undefined ? {} : { body: bytes ? body : JSON.stringify(body) }),
    });
    const json = res.headers.get("content-type")?.includes("json");
    // biome-ignore lint/suspicious/noExplicitAny: answers of many shapes.
    return { status: res.status, body: (json ? await res.json() : await res.text()) as any };
  }
  const newLayer = async () => {
    const { id } = await addUploadLayer(testDb);
    await givePermission(testDb, team.id, id, ["read"]);
    return id;
  };
  const newMap = async (layerIds: string[] = []) =>
    (await ask("POST", "/api/maps", ed, { title: "City", layerIds })).body.map;
  // biome-ignore lint/suspicious/noExplicitAny: a map as the API gives it.
  async function save(map: any, changes: Record<string, unknown> = {}, person = ed) {
    const res = await ask("PUT", `/api/maps/${map.id}`, person, { ...map, ...changes });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.map;
  }
  const versions = async (id: string, cursor = "") => {
    const res = await ask("GET", `/api/maps/${id}/versions${cursor && `?cursor=${cursor}`}`, ed);
    expect(res.status).toBe(200);
    return res.body as {
      versions: {
        id: string;
        name: string | null;
        by: { id: string; name: string } | null;
        current: boolean;
      }[];
      next: string | null;
    };
  };
  const authors = async (id: string) =>
    (await versions(id)).versions.map((v) => v.by?.name ?? null);
  const restore = async (id: string, version: string, revision?: number) =>
    ask("POST", `/api/maps/${id}/versions/${version}/restore`, ed, {
      revision: revision ?? (await ask("GET", `/api/maps/${id}`, ed)).body.map.revision,
    });
  const item = (layerId: string, more: Record<string, unknown> = {}) => ({
    layerId,
    styleId: null,
    visible: true,
    opacity: 1,
    ...more,
  });

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    team = await addTeam(testDb, "Readers");
    ada = (await addPerson(testDb, "Ada", "admin")).id;
    ed = (await addPerson(testDb, "Ed", "editor", [team])).id;
    db = createDb(testDb.urlFor("karta_app"), "5s");
    api = testApi(db);
    layer = await newLayer();
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  describe("are kept", () => {
    it("when a map is made, saved, renamed or copied, and not when nothing changed", async () => {
      const map = await newMap([layer]);
      expect(await authors(map.id)).toEqual(["Ed"]);
      let saved = await save(map);
      expect(saved.revision).toBe(2);
      expect(await authors(map.id)).toEqual(["Ed"]);
      saved = await save(saved, { title: "Town" }, ada);
      await ask("PATCH", `/api/maps/${map.id}`, ed, { title: "Village" });
      // Keywords alone bump no revision, and are still a version, after the one before.
      await ask("PATCH", `/api/maps/${map.id}`, ada, { keywords: ["one"] });
      // The slug is not in a version.
      await ask("PATCH", `/api/maps/${map.id}`, ada, { slug: `village-${map.id}` });
      expect(await authors(map.id)).toEqual(["Ada", "Ed", "Ada", "Ed"]);
      const { versions: list } = await versions(map.id);
      expect(list.map((v) => v.current)).toEqual([true, false, false, false]);
      const { body } = await ask("POST", `/api/maps/${map.id}/duplicate`, ada);
      const { rows } = await sql("select user_id from karta.map_versions where map_id = $1", [
        body.map.id,
      ]);
      expect(rows).toEqual([{ user_id: ada }]);
    });

    it("with what changed outside the editor, before the next save", async () => {
      // As of before there were versions.
      const old = await newMap([layer]);
      await sql("delete from karta.map_versions where map_id = $1", [old.id]);
      expect(await versions(old.id)).toEqual({ versions: [], next: null });
      await save(old, { title: "New" });
      expect(await authors(old.id)).toEqual(["Ed", null]);

      // As the worker renames a field, which bumps the revision.
      const renamed = await save(await newMap([layer]), {
        layers: [item(layer, { filter: RULE })],
      });
      await sql(
        `update karta.map_layers set filter = jsonb_set(filter, '{attr}', '"name"') where map_id = $1`,
        [renamed.id],
      );
      await sql("update karta.maps set revision = revision + 1 where id = $1", [renamed.id]);
      expect((await versions(renamed.id)).versions[0]?.current).toBe(false);
      await ask("PATCH", `/api/maps/${renamed.id}`, ed, { title: "New" });
      expect(await authors(renamed.id)).toEqual(["Ed", null, "Ed", "Ed"]);

      // A deleted layer bumps nothing.
      const gone = await newLayer();
      const map = await newMap([gone]);
      await sql("delete from karta.layers where id = $1", [gone]);
      const [before] = (await versions(map.id)).versions;
      expect(before?.current).toBe(false);
      const { body } = await restore(map.id, before?.id ?? "");
      expect(body.leftOut).toEqual({ layers: 1, styles: 0, basemap: false });
      // The map without the layer is what it was before, and is again: one version.
      expect(await authors(map.id)).toEqual([null, "Ed"]);
      expect((await versions(map.id)).versions[0]?.current).toBe(true);
    });
  });

  it("are listed 50 at a time, and named", async () => {
    const map = await newMap();
    // All at one moment and one revision: only the id tells them apart.
    await sql(
      `insert into karta.map_versions (map_id, revision, doc, created_at)
       select $1, 1, '{}', '2026-01-01T00:00:00.123456Z' from generate_series(1, 60)`,
      [map.id],
    );
    const first = await versions(map.id);
    expect(first.versions).toHaveLength(50);
    const second = await versions(map.id, first.next ?? "");
    expect(second.versions).toHaveLength(11);
    expect(second.next).toBeNull();
    const all = [...first.versions, ...second.versions];
    expect(new Set(all.map((v) => v.id)).size).toBe(61);
    expect(all.filter((v) => v.current)).toEqual([first.versions[0]]);
    expectDocumented("listMapVersions", 200, first);
    for (const cursor of ["x", Buffer.from('[1,"now()","x"]').toString("base64url")]) {
      const res = await ask("GET", `/api/maps/${map.id}/versions?cursor=${cursor}`, ed);
      expect(res).toMatchObject({ status: 400, body: { error: "invalid_cursor" } });
    }

    const url = `/api/maps/${map.id}/versions/${first.versions[0]?.id}`;
    const named = await ask("PATCH", url, ed, { name: "  For the council " });
    expectDocumented("renameMapVersion", 200, named.body);
    expect(named.body.version).toMatchObject({
      name: "For the council",
      by: { id: ed, name: "Ed" },
      current: true,
    });
    for (const name of ["", "   ", "x".repeat(101), 1, undefined]) {
      expect((await ask("PATCH", url, ed, { name })).body.error).toBe("invalid_body");
    }
    expect((await ask("PATCH", url, ed, { name: null })).body.version.name).toBeNull();
    const { rows } = await sql(
      "select action, title, details from karta.audit_events where entity_type = 'map_version' and entity_id = $1 order by at",
      [first.versions[0]?.id],
    );
    expect(rows[0]).toEqual({
      action: "update",
      title: "For the council",
      details: { parent: { type: "map", id: map.id } },
    });
  });

  describe("a restore", () => {
    it("brings back everything but the slug, as a save of its own", async () => {
      const [other, basemap] = [
        await newLayer(),
        (
          await sql(
            "insert into karta.basemaps (name, type, url) values ('B', 'raster_tiles', 'https://b.example/{z}/{x}/{y}.png') returning id",
          )
        ).rows[0].id,
      ];
      const { rows } = await sql(
        "insert into karta.styles (layer_id, name, spec) select layer_id, 'Second', spec from karta.styles where layer_id = $1 returning id",
        [layer],
      );
      const map = await save(await newMap([layer]), {
        title: "All of it",
        description: "Words",
        keywords: ["a", "b"],
        basemapId: basemap,
        view: { center: [1.5, 2], zoom: 3.25, bearing: 0, pitch: 10 },
        groups: [{ id: GROUP, title: "Group", folded: true }],
        design: withPicture(null),
        layers: [
          item(other, { visible: false, opacity: 0.3, style: OWN_STYLE, below: "names" }),
          item(layer, {
            styleId: rows[0].id,
            groupId: GROUP,
            filter: RULE,
            interaction: { text: "**{name}**" },
          }),
        ],
      });
      const [version] = (await versions(map.id)).versions;
      const slug = `other-${map.id}`;
      const empty = await save(map, {
        slug,
        title: "Empty",
        description: null,
        keywords: [],
        basemapId: null,
        noBasemap: true,
        view: null,
        groups: [],
        design: null,
        layers: [],
      });
      const res = await restore(map.id, version?.id ?? "");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expectDocumented("restoreMapVersion", 200, res.body);
      expect(res.body.leftOut).toEqual({ layers: 0, styles: 0, basemap: false });
      expect(res.body.map).toEqual({
        ...map,
        slug,
        revision: empty.revision + 1,
        updatedAt: expect.any(String),
      });
      const list = (await versions(map.id)).versions;
      expect(list).toHaveLength(4);
      expect(list[0]).toMatchObject({ by: { name: "Ed" }, current: true });
      const { rows: told } = await sql(
        "select action, title, details from karta.audit_events where entity_type = 'map_version' and entity_id = $1",
        [version?.id],
      );
      expect(told).toEqual([
        {
          action: "restore",
          title: "All of it",
          details: { parent: { type: "map", id: map.id } },
        },
      ]);
    });

    it("refuses a revision that isn't the map's, so of two at once one waits in vain", async () => {
      const map = await newMap([layer]);
      const [version] = (await versions(map.id)).versions;
      const saved = await save(map, { title: "Second" });
      const id = version?.id ?? "";
      expect((await restore(map.id, id, map.revision)).body.error).toBe("map_changed");
      const both = await Promise.all([
        restore(map.id, id, saved.revision),
        restore(map.id, id, saved.revision),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      const { revision } = both.find((r) => r.status === 200)?.body.map ?? {};
      const mixed = await Promise.all([
        restore(map.id, id, revision),
        ask("PUT", `/api/maps/${map.id}`, ed, { ...saved, revision, title: "Third" }),
      ]);
      expect(mixed.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await restore(map.id, id, 0)).body.error).toBe("invalid_body");
    });

    it("repairs what is gone, and keeps a filter that no longer fits", async () => {
      const [gone, plain] = [await newLayer(), await newLayer()];
      const basemap = (
        await sql(
          "insert into karta.basemaps (name, type, url) values ('C', 'raster_tiles', 'https://c.example/{z}/{x}/{y}.png') returning id",
        )
      ).rows[0].id;
      const styleId = (
        await sql(
          "insert into karta.styles (layer_id, name, spec) select layer_id, 'Third', spec from karta.styles where layer_id = $1 returning id",
          [plain],
        )
      ).rows[0].id;
      const map = await save(await newMap(), {
        basemapId: basemap,
        groups: [{ id: GROUP, title: "Of the one that goes", folded: false }],
        layers: [
          item(gone, { groupId: GROUP }),
          item(layer, { filter: RULE, style: OWN_STYLE }),
          item(plain, { styleId }),
        ],
      });
      const [version] = (await versions(map.id)).versions;
      await save(map, { layers: [], groups: [], basemapId: null });
      await sql("delete from karta.basemaps where id = $1", [basemap]);
      await sql("delete from karta.styles where id = $1", [styleId]);
      await sql("delete from karta.layers where id = $1", [gone]);
      const before = (await sql("select attributes from karta.layers where id = $1", [layer]))
        .rows[0].attributes;
      await sql(
        `update karta.layers set attributes = '[{"name": "karta_fid", "type": "bigint"}]' where id = $1`,
        [layer],
      );
      // As a style of a kind that Karta no longer takes.
      await sql(
        `update karta.map_versions set doc = jsonb_set(doc, '{layers,1,style,layers,0,type}', '"unheard-of"') where id = $1`,
        [version?.id],
      );
      const { status, body } = await restore(map.id, version?.id ?? "");
      await sql("update karta.layers set attributes = $2 where id = $1", [
        layer,
        JSON.stringify(before),
      ]);
      expect(status).toBe(200);
      expect(body.leftOut).toEqual({ layers: 1, styles: 2, basemap: true });
      expect(body.map).toMatchObject({ basemapId: null, noBasemap: false, groups: [] });
      expect(body.map.layers).toMatchObject([
        { layerId: layer, style: null, filter: RULE, filterProblem: expect.any(String) },
        { layerId: plain, styleId: null, style: null },
      ]);
    });

    it("changes nothing when it can't read the design, nor shows its preview", async () => {
      const map = await save(await newMap([layer]), { design: withPicture(null) });
      const [version] = (await versions(map.id)).versions;
      const now = await save(map, { design: null });
      const bad = [
        '{"version": 0}',
        JSON.stringify({
          version: 1,
          panels: [
            {
              id: "p",
              place: "left",
              blocks: [{ id: "b", type: "picture", image: null, href: "javascript:alert(1)" }],
            },
          ],
        }),
      ];
      for (const design of bad) {
        await sql(
          "update karta.map_versions set doc = jsonb_set(doc, '{design}', $2::jsonb) where id = $1",
          [version?.id, design],
        );
        const answers = [
          await restore(map.id, version?.id ?? ""),
          await ask("GET", `/api/map-drafts/${version?.id}/style.json`, ed),
        ];
        for (const answer of answers) {
          expect(answer).toMatchObject({ status: 422, body: { error: "version_unreadable" } });
        }
      }
      expect((await ask("GET", `/api/maps/${map.id}`, ed)).body.map).toEqual(now);
      expect((await versions(map.id)).versions).toHaveLength(3);
    });
  });

  it("have a preview like a draft's, without a camera", async () => {
    const map = await newMap([layer]);
    const [version] = (await versions(map.id)).versions;
    await ask("PATCH", `/api/maps/${map.id}/versions/${version?.id}`, ed, { name: "First" });
    await save(map, { title: "Now", layers: [] });
    const url = `/api/map-drafts/${version?.id}`;
    const { body: style } = await ask("GET", `${url}/style.json`, ed);
    expect(style.name).toBe("City");
    expect(style.metadata["karta:layers"]).toHaveLength(1);
    expect(style.metadata["karta:draft"]).toEqual({
      version: 1,
      unsaved: true,
      closed: [],
      hidden: 0,
      kept: { name: "First", createdAt: expect.stringMatching(/^\d{4}-.+Z$/) },
    });
    const view = { center: [1, 2], zoom: 3, bearing: 0, pitch: 0 };
    expect((await ask("POST", `${url}/camera`, ed, { view })).body.error).toBe("draft_not_found");
    const events = await api.app.request(`${url}/events`, { headers: { "x-test-user": ed } });
    const reader = events.body?.getReader();
    let text = "";
    while (reader && !text.includes('data: {"version":1}')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader?.cancel();
    expect(text).toContain("event: draft");
  });

  it("are deleted by age and number, never one with a name", async () => {
    await sql("delete from karta.map_versions");
    /** Unnamed versions, the first the newest, so many days old. */
    const fill = async (count: number, days: number) => {
      const { id } = await newMap();
      await sql("delete from karta.map_versions where map_id = $1", [id]);
      await sql(
        `insert into karta.map_versions (map_id, revision, doc, created_at)
         select $1, 10000 - n, '{}', now() - make_interval(days => $3) from generate_series(1, $2) n`,
        [id, count, days],
      );
      return id;
    };
    const left = async (id: string) =>
      (await sql("select revision from karta.map_versions where map_id = $1 order by 1 desc", [id]))
        .rows;
    const maps = {
      few: await fill(49, 31),
      enough: await fill(50, 31),
      many: await fill(51, 31),
      young: await fill(60, 29),
      named: await fill(60, 31),
      flood: await fill(503, 1),
    };
    await sql("update karta.map_versions set name = 'Kept' where map_id = $1 and revision = 9940", [
      maps.named,
    ]);
    // Named ones have no place among the 500.
    await sql(
      "update karta.map_versions set name = 'Kept' where map_id = $1 and revision in (9999, 9497)",
      [maps.flood],
    );
    expect(await api.mapVersions.deleteOld()).toBe(1 + 9 + 1);
    const counts: Record<string, number> = {};
    for (const [name, id] of Object.entries(maps)) counts[name] = (await left(id)).length;
    expect(counts).toEqual({ few: 49, enough: 50, many: 50, young: 60, named: 51, flood: 502 });
    expect((await left(maps.many)).at(-1)).toEqual({ revision: 9950 });
    expect((await left(maps.named)).at(-1)).toEqual({ revision: 9940 });
    const flood = (await left(maps.flood)).map((r: { revision: number }) => r.revision);
    expect(flood.slice(-2)).toEqual([9499, 9497]);
    expect(await api.mapVersions.deleteOld()).toBe(0);
  });

  describe("deleting one (D-228)", () => {
    const aDayLater = async () => {
      await api.mapImages.deleteUnused();
      await sql("update karta.map_images set unused_since = unused_since - interval '25 hours'");
      await api.mapImages.deleteUnused();
    };
    const has = async (image: string) => (await api.storage.get(mapImageKey(image))) !== null;
    const remove = (mapId: string, versionId: string | undefined, person = ed) =>
      ask("DELETE", `/api/maps/${mapId}/versions/${versionId}`, person);

    it("takes it away for good, but never the map as it is now", async () => {
      const map = await newMap();
      const noted = await save(map, { description: "Call Kim on 555 0100" });
      const fixed = await save(noted, { description: null });
      const [now, mistake, first] = (await versions(map.id)).versions;
      await ask("PATCH", `/api/maps/${map.id}/versions/${mistake?.id}`, ed, { name: "Oops" });

      const current = await remove(map.id, now?.id);
      expect(current).toMatchObject({ status: 409, body: { error: "version_current" } });
      const res = await remove(map.id, mistake?.id);
      expect(res.status, JSON.stringify(res.body)).toBe(204);
      expect((await versions(map.id)).versions.map((v) => v.id)).toEqual([now?.id, first?.id]);
      expect((await remove(map.id, mistake?.id)).body.error).toBe("version_not_found");
      expect((await restore(map.id, mistake?.id ?? "")).body.error).toBe("version_not_found");
      expect((await ask("GET", `/api/map-drafts/${mistake?.id}/style.json`, ed)).status).toBe(404);
      // The map didn't move, and the next save doesn't bring the version back.
      expect((await ask("GET", `/api/maps/${map.id}`, ed)).body.map).toEqual(fixed);
      await save(fixed, { title: "Town" });
      const { rows: docs } = await sql(
        "select doc ->> 'description' as description from karta.map_versions where map_id = $1",
        [map.id],
      );
      expect(docs).toEqual(Array(3).fill({ description: null }));

      // Said with its name and its time, and nothing of what it held.
      const { rows } = await sql(
        "select action, title, details from karta.audit_events where entity_type = 'map_version' and entity_id = $1 and action = 'delete'",
        [mistake?.id],
      );
      expect(rows).toEqual([
        {
          action: "delete",
          title: "Oops",
          details: { parent: { type: "map", id: map.id }, createdAt: expect.any(String) },
        },
      ]);
      const { rows: all } = await sql(
        "select row_to_json(e)::text as text from karta.audit_events e",
      );
      expect(all.some((r: { text: string }) => r.text.includes("555 0100"))).toBe(false);

      // Once the map changed outside the editor, its newest version isn't it any more.
      await sql("update karta.maps set title = 'Renamed' where id = $1", [map.id]);
      const [newest] = (await versions(map.id)).versions;
      expect(newest?.current).toBe(false);
      expect((await remove(map.id, newest?.id)).status).toBe(204);
    });

    it("lets go of the pictures that only it named, a day later, and of no other", async () => {
      const map = await newMap();
      const url = `/api/maps/${map.id}/images`;
      const send = async () => (await ask("POST", url, ed, PNG)).body.image as string;
      const [wrong, shared, kept, drafted] = [
        await send(),
        await send(),
        await send(),
        await send(),
      ];
      const both = (a: string, b: string): MapDesign => ({
        version: 1,
        panels: [
          {
            id: "p1",
            place: "top-left",
            blocks: [
              { id: "b1", type: "picture", image: a },
              { id: "b2", type: "picture", image: b },
            ],
          },
        ],
      });
      // Three versions: one with the wrong photo, one that shares a picture with it, and the map.
      let saved = await save(map, { design: both(wrong, shared) });
      const mistake = (await versions(map.id)).versions[0];
      saved = await save(saved, { design: both(shared, drafted) });
      const other = (await versions(map.id)).versions[0];
      saved = await save(saved, { design: both(kept, drafted) });
      await aDayLater();
      expect(await Promise.all([wrong, shared, kept, drafted].map(has))).toEqual(
        Array(4).fill(true),
      );

      expect((await remove(map.id, mistake?.id)).status).toBe(204);
      // Not at once (rule 7): an open tab may still bring it back.
      await api.mapImages.deleteUnused();
      expect(await has(wrong)).toBe(true);
      await aDayLater();
      expect(await Promise.all([wrong, shared, kept, drafted].map(has))).toEqual([
        false,
        true,
        true,
        true,
      ]);
      expect((await ask("GET", `${url}/${wrong}`, ed)).status).toBe(404);
      expect((await ask("GET", `${url}/${shared}`, ed)).status).toBe(200);
      expect(
        (await sql("select name from karta.map_images where name = $1", [wrong])).rows,
      ).toEqual([]);

      // The other version goes too: what the map or a draft names still stays.
      saved = await save(saved, { design: withPicture(kept) });
      const draft = await ask("PUT", `/api/maps/${map.id}/draft`, ed, {
        version: null,
        baseRevision: saved.revision,
        doc: {
          slug: saved.slug,
          title: saved.title,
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
      expect(draft.status, JSON.stringify(draft.body)).toBe(200);
      for (const v of (await versions(map.id)).versions) {
        if (!v.current) expect((await remove(map.id, v.id)).status).toBe(204);
      }
      expect(other && (await versions(map.id)).versions).toHaveLength(1);
      await aDayLater();
      expect(await Promise.all([shared, kept, drafted].map(has))).toEqual([false, true, true]);
    });
  });

  it("keep their pictures, which take none of the map's places", async () => {
    const map = await newMap();
    const url = `/api/maps/${map.id}/images`;
    const { image } = (await ask("POST", url, ed, PNG)).body;
    const saved = await save(map, { design: withPicture(image) });
    const has = async () => (await api.storage.get(mapImageKey(image))) !== null;
    const aDayLater = async () => {
      await api.mapImages.deleteUnused();
      await sql("update karta.map_images set unused_since = unused_since - interval '25 hours'");
      await api.mapImages.deleteUnused();
    };
    const fill = (count: number) =>
      sql(
        `insert into karta.map_images (name, map_id, size)
         select gen_random_uuid() || '.png', $1, 1 from generate_series(1, $2)`,
        [map.id, count],
      );
    await fill(59);
    expect((await ask("POST", url, ed, PNG)).body.error).toBe("too_many_images");
    await save(saved, { design: null });
    // Only a version names it now: its place is free, for one.
    const last = await ask("POST", url, ed, PNG);
    expect(last.status).toBe(201);
    expect((await ask("POST", url, ed, PNG)).body.error).toBe("too_many_images");
    await aDayLater();
    expect(await has()).toBe(true);
    // For the preview, also when it was sent to another map.
    await sql("update karta.map_images set map_id = null where name = $1", [image]);
    expect((await ask("GET", `${url}/${image}`, ed)).status).toBe(200);

    await sql("delete from karta.map_versions where map_id = $1", [map.id]);
    await api.mapImages.deleteUnused();
    expect(await has()).toBe(true);
    await aDayLater();
    expect(await has()).toBe(false);
  });
});
