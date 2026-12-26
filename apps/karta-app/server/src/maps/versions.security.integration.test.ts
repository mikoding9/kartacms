/**
 * What a restored version may not do (D-217): open a layer, widen a share or make
 * a map public; and who may see and restore versions at all. Through the whole /api.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createMapService } from "./service.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const RULE = { attr: "region", op: "eq", value: "West" };

describe.skipIf(!adminUrl)("what restoring a map's version can't do (D-217)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  /** Pat's team, whose publishers may make its layers public. */
  let town: TestTeam;
  let guests: TestTeam;
  let ada: string;
  let pat: string;
  let gus: string;
  let vic: string;

  const sql = (text: string, values: unknown[] = []) => testDb.query("superuser", text, values);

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

  /** A private layer that Pat could make public. */
  async function managed(): Promise<string> {
    const { id } = await addUploadLayer(testDb);
    await givePermission(testDb, town.id, id, ["read", "manage"]);
    return id;
  }
  const secret = async () => (await addUploadLayer(testDb)).id;
  const item = (layerId: string) => ({ layerId, styleId: null, visible: true, opacity: 1 });
  const mapNow = async (id: string) => (await ask("GET", `/api/maps/${id}`, ada)).body.map;

  async function save(id: string, layerIds: string[], person = pat, changes = {}) {
    const map = await mapNow(id);
    const layers = layerIds.map(item);
    const res = await ask("PUT", `/api/maps/${id}`, person, { ...map, layers, ...changes });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.map;
  }
  /** A map that once had `then` and has `now`; the version is the one with `then`. */
  async function mapThen(then: string[], now: string[], person = pat) {
    const { body } = await ask("POST", "/api/maps", person, { title: "City", layerIds: then });
    const id: string = body.map.id;
    const versions = await ask("GET", `/api/maps/${id}/versions`, person);
    await save(id, now, person);
    return { id, slug: body.map.slug as string, version: versions.body.versions[0].id as string };
  }
  async function restore(
    map: { id: string; version: string },
    person = ada,
    openLayers?: string[],
  ) {
    const { revision } = await mapNow(map.id);
    return ask("POST", `/api/maps/${map.id}/versions/${map.version}/restore`, person, {
      revision,
      ...(openLayers ? { openLayers } : {}),
    });
  }
  /** Refused with just these layers, and the map as it was. */
  async function asksFor(
    map: { id: string; version: string },
    layerIds: string[],
    { person = ada, openLayers }: { person?: string; openLayers?: string[] } = {},
  ) {
    const state = async () => [
      await mapNow(map.id),
      await openedOf(map.id),
      (await sql("select id from karta.map_versions where map_id = $1 order by id", [map.id])).rows,
    ];
    const before = await state();
    const { status, body } = await restore(map, person, openLayers);
    expect(status, JSON.stringify(body)).toBe(409);
    const layers = [];
    for (const id of layerIds) {
      // Whoever restores may read each of them.
      const read = await ask("GET", `/api/layers/${id}`, person);
      expect(read.status).toBe(200);
      layers.push({ id, title: read.body.layer.title });
    }
    expect(body).toEqual({ error: "layers_would_open", message: expect.any(String), layers });
    expect(await state()).toEqual(before);
  }
  const layersOf = async (id: string) =>
    (await mapNow(id)).layers.map((l: { layerId: string }) => l.layerId);
  const openedOf = async (id: string) =>
    (await sql("select opened_layer_ids as o from karta.maps where id = $1", [id])).rows[0].o;
  const publish = async (id: string, person = pat) => {
    const res = await ask("POST", `/api/maps/${id}/visibility`, person, { visibility: "public" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const visitorsGet = async (slug: string) =>
    (await api.app.request(`/pub/maps/${slug}/style.json`)).text();
  const giveKey = async (id: string) => {
    const res = await ask("POST", `/api/maps/${id}/keys`, ada, { name: "QGIS" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    town = await addTeam(testDb, "Town");
    guests = await addTeam(testDb, "Guests");
    ada = (await addPerson(testDb, "Ada", "admin")).id;
    pat = (await addPerson(testDb, "Pat", "publisher", [town])).id;
    gus = (await addPerson(testDb, "Gus", "viewer", [guests])).id;
    vic = (await addPerson(testDb, "Vic", "editor", [town])).id;
    db = createDb(testDb.urlFor("karta_app"), "5s");
    api = testApi(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await sql("update karta.teams set can_make_public = (name = 'Town')");
    await sql("update karta.users set status = 'active'");
    await sql("update karta.users set role = 'publisher' where id = $1", [pat]);
    await sql("update karta.users set role = 'admin' where id = $1", [ada]);
  });

  it("keeps a private map private, unlisted and taken down", async () => {
    const a = await managed();
    const map = await mapThen([a], [a]);
    await publish(map.id);
    await ask("PUT", `/api/maps/${map.id}/listing`, ada, { listed: true });
    // A version of the public, listed map.
    await save(map.id, [a], pat, { title: "While public" });
    const [version] = (await ask("GET", `/api/maps/${map.id}/versions`, pat)).body.versions;
    await ask("POST", `/api/maps/${map.id}/visibility`, ada, { visibility: "private" });
    await save(map.id, []);
    for (const person of [pat, ada]) {
      const { status, body } = await restore({ id: map.id, version: version.id }, person);
      expect(status).toBe(200);
      expect(body.map).toMatchObject({
        title: "While public",
        visibility: "private",
        listed: false,
        takenDown: true,
      });
      expect(await openedOf(map.id)).toEqual([]);
    }
    expect((await api.app.request(`/pub/maps/${map.slug}/style.json`)).status).not.toBe(200);
  });

  describe("on a public map", () => {
    it("leaves out what its owner couldn't open, though an admin restores", async () => {
      const [mine, theirs] = [await managed(), await secret()];
      const map = await mapThen([mine, theirs], [mine], ada);
      await sql("update karta.maps set owner_id = $2 where id = $1", [map.id, pat]);
      await publish(map.id);
      const { status, body } = await restore(map);
      expect(status).toBe(200);
      expect(body.leftOut).toEqual({ layers: 1, styles: 0, basemap: false });
      expect(JSON.stringify(body)).not.toContain(theirs);
      expect(await layersOf(map.id)).toEqual([mine]);
      expect(await openedOf(map.id)).toEqual([mine]);
      expect(await visitorsGet(map.slug)).not.toContain(theirs);
    });

    it("doesn't open a layer that is on it but closed, as an admin's save would", async () => {
      const [mine, open] = [await managed(), await secret()];
      await sql("update karta.layers set visibility = 'public' where id = $1", [open]);
      const map = await mapThen([mine, open], [mine, open]);
      await publish(map.id);
      expect(await openedOf(map.id)).toEqual([mine]);
      await sql("update karta.layers set visibility = 'private' where id = $1", [open]);
      const { body } = await restore(map);
      expect(body.leftOut.layers).toBe(1);
      expect(await openedOf(map.id)).toEqual([mine]);
      expect(await visitorsGet(map.slug)).not.toContain(open);
    });

    it("gives back what the owner could open, and doesn't record a public layer as opened", async () => {
      const [stays, back, open] = [await managed(), await managed(), await managed()];
      await sql("update karta.layers set visibility = 'public' where id = $1", [open]);
      const map = await mapThen([stays, back, open], [stays]);
      await publish(map.id);
      for (const person of [ada, pat]) await asksFor(map, [back], { person });
      expect((await restore(map, pat, [back])).body.leftOut.layers).toBe(0);
      expect(await layersOf(map.id)).toEqual([stays, back, open]);
      expect(await openedOf(map.id)).toEqual([stays, back]);
      // Private again, that layer is closed here too.
      await sql("update karta.layers set visibility = 'private' where id = $1", [open]);
      expect(await visitorsGet(map.slug)).not.toContain(open);
    });

    it("asks for each layer it would open, also one that came up since", async () => {
      const [one, two] = [await managed(), await managed()];
      await sql("update karta.layers set visibility = 'public' where id = $1", [two]);
      const map = await mapThen([one, two], []);
      await publish(map.id);
      await asksFor(map, [one]);
      await sql("update karta.layers set visibility = 'private' where id = $1", [two]);
      await asksFor(map, [one, two], { openLayers: [one] });
      // Naming more than would open does no harm, and opens nothing else.
      const other = await secret();
      const { status } = await restore(map, pat, [one, two.toUpperCase(), other]);
      expect(status).toBe(200);
      expect(await openedOf(map.id)).toEqual([one, two]);
      // Open already: nothing to ask.
      expect((await restore(map, pat)).status).toBe(200);
      expect((await restore(map, pat, ["nope"])).body.error).toBe("invalid_body");
    });

    it("asks for a layer that is on it, and was closed on purpose", async () => {
      const mine = await managed();
      await sql("update karta.layers set visibility = 'public' where id = $1", [mine]);
      const map = await mapThen([mine], [mine]);
      await publish(map.id);
      await sql("update karta.layers set visibility = 'private' where id = $1", [mine]);
      await asksFor(map, [mine], { person: pat });
      expect(await visitorsGet(map.slug)).not.toContain(mine);
      expect((await restore(map, pat, [mine])).status).toBe(200);
      expect(await openedOf(map.id)).toEqual([mine]);
    });

    it("says first that someone else saved the map", async () => {
      const back = await managed();
      const map = await mapThen([back], []);
      await publish(map.id);
      const url = `/api/maps/${map.id}/versions/${map.version}/restore`;
      expect((await ask("POST", url, ada, { revision: 1 })).body.error).toBe("map_changed");
    });

    const lost: [string, (layer: string) => Promise<unknown>][] = [
      ["lost the read", (l) => sql("delete from karta.permissions where layer_id = $1", [l])],
      ["may not make public now", () => sql("update karta.teams set can_make_public = false")],
      ["would bypass a new row rule", (l) => givePermission(testDb, guests.id, l, ["read"], RULE)],
      [
        "is an editor now",
        () => sql("update karta.users set role = 'editor' where id = $1", [pat]),
      ],
      ["is disabled", () => sql("update karta.users set status = 'disabled' where id = $1", [pat])],
    ];
    it.each(lost)("leaves a layer out when the owner %s", async (_, lose) => {
      const back = await managed();
      const map = await mapThen([back], []);
      await publish(map.id);
      await lose(back);
      const { status, body } = await restore(map);
      expect(status).toBe(200);
      expect(body.leftOut.layers).toBe(1);
      expect(await layersOf(map.id)).toEqual([]);
      expect(await openedOf(map.id)).toEqual([]);
    });

    it("asks only the admin when the owner is gone", async () => {
      const back = await secret();
      const map = await mapThen([back], [], ada);
      await sql("update karta.maps set owner_id = null where id = $1", [map.id]);
      await publish(map.id, ada);
      await asksFor(map, [back]);
      expect((await restore(map, ada, [back])).body.leftOut.layers).toBe(0);
      expect(await openedOf(map.id)).toEqual([back]);
    });

    it("refuses its owner once a layer it opens isn't theirs to open", async () => {
      const [mine, more] = [await managed(), await managed()];
      const map = await mapThen([], [mine, more]);
      await publish(map.id);
      await givePermission(testDb, guests.id, mine, ["read"], RULE);
      // Who may not edit it any more may not see its versions either.
      expect((await restore(map, pat)).body.error).toBe("map_not_editable");
      const { revision } = await mapNow(map.id);
      const actor = {
        id: pat,
        isAdmin: false,
        teamIds: [town.id],
        unreadable: async () => [],
        key: undefined,
      };
      const maps = createMapService(db);
      const asOwner = () => maps.restore(map.id, map.version, { revision }, actor);
      await expect(asOwner()).rejects.toMatchObject({ code: "row_rule_admin_only" });
      await sql("delete from karta.permissions where layer_id = $1", [more]);
      await expect(asOwner()).rejects.toMatchObject({ code: "make_public_required" });
      expect(await layersOf(map.id)).toEqual([mine, more]);
    });
  });

  it("adds nothing to what a map key reads but what both could open", async () => {
    const [stays, theirs, ruled, mine, open] = [
      await secret(),
      await secret(),
      await managed(),
      await managed(),
      await secret(),
    ];
    await sql("update karta.layers set visibility = 'public' where id = $1", [open]);
    await givePermission(testDb, guests.id, ruled, ["read"], RULE);
    const map = await mapThen([stays, theirs, ruled, mine, open], [stays], ada);
    await sql("update karta.maps set owner_id = $2 where id = $1", [map.id, pat]);
    await giveKey(map.id);
    // Not what the key reads already, nor what everyone reads.
    await asksFor(map, [mine]);
    expect((await restore(map, ada, [mine])).body.leftOut.layers).toBe(2);
    expect(await layersOf(map.id)).toEqual([stays, mine, open]);
    expect(await openedOf(map.id)).toEqual([]);
  });

  it("grants a team nothing more through an admin's share", async () => {
    const [stays, back] = [await secret(), await secret()];
    const map = await mapThen([stays, back], [stays], ada);
    const share = await ask("PUT", `/api/maps/${map.id}/teams/${guests.id}`, ada, {
      grantLayers: true,
    });
    expect(share.status).toBe(200);
    expect((await restore(map)).status).toBe(200);
    expect(await layersOf(map.id)).toEqual([stays, back]);
    const { rows } = await sql(
      "select granted_layer_ids as g from karta.map_teams where map_id = $1",
      [map.id],
    );
    expect(rows).toEqual([{ g: [stays] }]);
    const seen = await ask("GET", `/api/maps/${map.id}`, gus);
    expect(seen.body.map.layers.map((l: { layerId: string }) => l.layerId)).toEqual([stays]);
  });

  describe("on a private map", () => {
    it("leaves out what the owner or the one who restores can't read", async () => {
      const [mine, theirs] = [await managed(), await secret()];
      const map = await mapThen([mine, theirs], [], ada);
      await sql("update karta.maps set owner_id = $2 where id = $1", [map.id, pat]);
      for (const person of [ada, pat]) {
        const { body } = await restore(map, person);
        expect(body.leftOut.layers).toBe(1);
        expect(JSON.stringify(body)).not.toContain(theirs);
        expect(await layersOf(map.id)).toEqual([mine]);
        await save(map.id, []);
      }
      await sql("delete from karta.permissions where layer_id = $1", [mine]);
      expect((await restore(map, pat)).body.leftOut.layers).toBe(2);
      // Gone looks the same as unreadable.
      await sql("delete from karta.layers where id = $1", [mine]);
      expect((await restore(map, pat)).body.leftOut.layers).toBe(2);
    });

    it("keeps a layer that is on it, with what it hides from its owner", async () => {
      const layer = await managed();
      const { body } = await ask("POST", "/api/maps", pat, { title: "City", layerIds: [layer] });
      const { id } = body.map;
      const [version] = (await ask("GET", `/api/maps/${id}/versions`, pat)).body.versions;
      await save(id, [], ada, { layers: [{ ...item(layer), filter: RULE }] });
      await sql("delete from karta.permissions where layer_id = $1", [layer]);
      const restored = await restore({ id, version: version.id }, pat);
      expect(restored.body.leftOut).toEqual({ layers: 0, styles: 0, basemap: false });
      expect(restored.body.map.layers[0]).toMatchObject({ filter: null, layer: { title: null } });
      expect((await mapNow(id)).layers[0].filter).toEqual(RULE);
    });
  });

  it("is only for who may edit the map now, by a session", async () => {
    const a = await managed();
    const [map, other] = [await mapThen([a], []), await mapThen([a], [])];
    const calls = async (person: string, m = map) => {
      const url = `/api/maps/${m.id}/versions`;
      return [
        await ask("GET", url, person),
        await ask("PATCH", `${url}/${m.version}`, person, { name: "Mine" }),
        await restore(m, person),
        await ask("DELETE", `${url}/${m.version}`, person),
      ].map((r) => `${r.status} ${r.body.error}`);
    };
    expect(await calls(vic)).toEqual(Array(4).fill("404 map_not_found"));
    await ask("PUT", `/api/maps/${map.id}/teams/${town.id}`, pat, {});
    expect(await calls(vic)).toEqual(Array(4).fill("403 map_not_editable"));
    // Another map's version, though both maps are theirs.
    const [, ...mixed] = await calls(pat, { ...map, version: other.version });
    expect(mixed).toEqual(Array(3).fill("404 version_not_found"));
    const [, ...nonsense] = await calls(pat, { ...map, version: "nope" });
    expect(nonsense).toEqual(Array(3).fill("404 version_not_found"));
    expect(
      (
        await sql("select count(*)::int as n from karta.map_versions where id = any($1)", [
          [map.version, other.version],
        ])
      ).rows,
    ).toEqual([{ n: 2 }]);

    // A key can't, nor an admin by a session that is older than their role.
    const maps = createMapService(db);
    const { revision } = await mapNow(map.id);
    const by = { id: ada, isAdmin: true, teamIds: [], unreadable: async () => [] };
    const asAda = (key: unknown) =>
      maps.restore(map.id, map.version, { revision }, { ...by, key } as never).then(
        () => "restored",
        (e: unknown) => (e instanceof ApiError ? e.code : e),
      );
    expect(await asAda({ id: "k", name: "k", prefix: "k", access: "write" })).toBe(
      "key_not_allowed",
    );
    const deleting = api.mapVersions.remove(map.id, map.version, {
      ...by,
      key: { id: "k", name: "k", prefix: "k", access: "write" },
    } as never);
    await expect(deleting).rejects.toMatchObject({ code: "key_not_allowed" });
    // Nor the owner of a map that an admin took over with a map key in the meantime.
    await giveKey(map.id);
    expect(
      (await ask("DELETE", `/api/maps/${map.id}/versions/${map.version}`, pat)).body.error,
    ).toBe("map_not_editable");
    const asPat = maps.restore(
      map.id,
      map.version,
      { revision },
      {
        ...by,
        id: pat,
        isAdmin: false,
        key: undefined,
      },
    );
    await expect(asPat).rejects.toMatchObject({ code: "admin_required" });
    await sql("update karta.users set role = 'editor' where id = $1", [ada]);
    expect(await asAda(undefined)).toBe("map_not_found");
    expect((await sql("select revision from karta.maps where id = $1", [map.id])).rows).toEqual([
      { revision },
    ]);
  });

  it("shows a preview with the reader's own rights, and none once the map isn't theirs", async () => {
    const [mine, theirs] = [await managed(), await secret()];
    const number = (id: string, layer: string) => ({ id, type: "number", layer, rows: "all" });
    const { body } = await ask("POST", "/api/maps", ada, { title: "City" });
    const { id } = body.map;
    await save(id, [mine, theirs], ada, {
      design: {
        version: 1,
        panels: [{ id: "p", place: "left", blocks: [number("n1", mine), number("n2", theirs)] }],
      },
    });
    const [version] = (await ask("GET", `/api/maps/${id}/versions`, ada)).body.versions;
    await save(id, [], ada, { design: null });
    await sql("update karta.maps set owner_id = $2 where id = $1", [id, pat]);
    const { title } = (await sql("select title from karta.layers where id = $1", [theirs])).rows[0];
    const url = `/api/map-drafts/${version.id}`;
    const { status, body: style } = await ask("GET", `${url}/style.json`, pat);
    expect(status).toBe(200);
    const text = JSON.stringify(style);
    expect(text).toContain(mine);
    for (const hidden of [theirs, title, "n2"]) expect(text).not.toContain(hidden);
    expect(style.metadata["karta:draft"].hidden).toBe(1);
    expect((await ask("GET", `${url}/data/n1`, pat)).status).toBe(200);
    expect((await ask("GET", `${url}/data/n2`, pat)).body.error).toBe("block_not_found");
    expect((await ask("GET", `${url}/data/n2`, ada)).status).toBe(200);
    await sql("update karta.maps set owner_id = $2 where id = $1", [id, ada]);
    for (const path of ["style.json", "data/n1", "events"]) {
      expect(await ask("GET", `${url}/${path}`, pat)).toMatchObject({
        status: 404,
        body: { error: "draft_not_found" },
      });
    }
  });

  describe("a design about a layer that closed (D-223)", () => {
    const chart = (id: string, layer: string) => ({
      id,
      type: "chart",
      form: "bars",
      heading: "Pay by grade",
      layer,
      field: "secret_grade",
    });
    const filter = (id: string, layer: string, also: string) => ({
      id,
      type: "filter",
      form: "values",
      layer,
      field: "region",
      also: [{ layer: also, field: "secret_grade" }],
    });
    const designOf = (mine: string, theirs: string) => ({
      version: 1,
      panels: [
        {
          id: "p",
          place: "left",
          blocks: [
            chart("c1", mine),
            chart("c2", theirs),
            filter("f1", mine, theirs),
            { id: "l", type: "layers", only: [mine, theirs] },
          ],
        },
      ],
      views: [{ id: "v", name: "Start", center: [0, 0], zoom: 1, layers: [mine, theirs] }],
      scene: { globe: true, terrain: { layer: theirs, exaggeration: 3 } },
    });
    const closed = (id: string) => ({ id, type: "closed" });
    const stored = async (id: string) =>
      (await sql("select design from karta.maps where id = $1", [id])).rows[0].design;
    const close = (layerId: string) =>
      sql("delete from karta.permissions where layer_id = $1", [layerId]);
    const share = (mapId: string, team: TestTeam) =>
      sql("insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, false)", [
        mapId,
        team.id,
      ]);
    /** Pat's map with a design about both layers, of which the second has closed. */
    async function halfClosed() {
      const [mine, theirs] = [await managed(), await managed()];
      const { body } = await ask("POST", "/api/maps", pat, {
        title: "City",
        layerIds: [mine, theirs],
      });
      const id: string = body.map.id;
      const design = designOf(mine, theirs);
      const map = await save(id, [mine, theirs], pat, { design });
      expect(map.design).toEqual(design);
      return { id, slug: map.slug as string, mine, theirs, design };
    }

    it("has a marker for the owner, which a save turns back into what it was", async () => {
      const { id, mine, theirs, design } = await halfClosed();
      await close(theirs);
      const { map } = (await ask("GET", `/api/maps/${id}`, pat)).body;
      expect(map.design.panels[0].blocks).toEqual([
        design.panels[0]?.blocks[0],
        closed("c2"),
        // Its other layer is open, but it can't be shown in part and kept whole.
        closed("f1"),
        { id: "l", type: "layers", only: [mine, theirs] },
      ]);
      expect(map.design.scene).toEqual({ globe: true, terrain: { layer: "closed" } });
      // An admin sees it all.
      expect((await mapNow(id)).design).toEqual(design);

      // Sent back as it is, moved to another panel, or beside a block that changed.
      const back = await ask("PUT", `/api/maps/${id}`, pat, map);
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(back.body.map.design).toEqual(map.design);
      expect(await stored(id)).toEqual(design);
      const moved = structuredClone(back.body.map);
      const [first, c2, f1, list] = moved.design.panels[0].blocks;
      moved.design.panels = [
        { id: "p", place: "left", blocks: [{ ...first, heading: "Mine" }, f1, list] },
        { id: "q", place: "right", blocks: [c2, closed("nothing")] },
      ];
      expect((await ask("PUT", `/api/maps/${id}`, pat, moved)).status).toBe(200);
      const after = await stored(id);
      expect(after.panels[0].blocks[0].heading).toBe("Mine");
      expect(after.panels[0].blocks[1]).toEqual(design.panels[0]?.blocks[2]);
      expect(after.panels[1].blocks).toEqual([design.panels[0]?.blocks[1]]);
      expect(after.scene).toEqual(design.scene);

      // Taken off is taken off.
      const less = (await ask("GET", `/api/maps/${id}`, pat)).body.map;
      less.design.panels.pop();
      less.design.scene = { globe: true };
      expect((await ask("PUT", `/api/maps/${id}`, pat, less)).status).toBe(200);
      expect(JSON.stringify(await stored(id))).not.toContain('"c2"');
      expect((await stored(id)).scene).toEqual({ globe: true });
    });

    it("says nothing of it to other readers, on the page neither", async () => {
      const { id, slug, mine, theirs, design } = await halfClosed();
      await close(theirs);
      await share(id, town);
      const seen = await ask("GET", `/api/maps/${id}`, vic);
      expect(seen.status).toBe(200);
      expect(seen.body.map.design.panels[0].blocks).toEqual([
        design.panels[0]?.blocks[0],
        { ...design.panels[0]?.blocks[2], also: [] },
        { id: "l", type: "layers", only: [mine] },
      ]);
      expect(seen.body.map.design.views[0].layers).toEqual([mine]);
      expect(seen.body.map.design.scene).toEqual({ globe: true });
      expect(JSON.stringify(seen.body)).not.toContain(theirs);

      await sql(
        "update karta.maps set visibility = 'public', no_basemap = true, opened_layer_ids = array[$2::uuid] where id = $1",
        [id, mine],
      );
      const page = await visitorsGet(slug);
      expect(page).toContain(mine);
      for (const hidden of [theirs, '"c2"', '"terrain"']) expect(page).not.toContain(hidden);
    });

    it("leaves it out of a copy, and keeps it in the versions", async () => {
      const { id, theirs, design } = await halfClosed();
      await close(theirs);
      const copy = await ask("POST", `/api/maps/${id}/duplicate`, pat, {});
      expect(copy.status, JSON.stringify(copy.body)).toBe(201);
      const text = JSON.stringify(await stored(copy.body.map.id));
      for (const hidden of [theirs, '"closed"', '"c2"']) expect(text).not.toContain(hidden);

      const [version] = (await ask("GET", `/api/maps/${id}/versions`, pat)).body.versions;
      const { map } = (await ask("GET", `/api/maps/${id}`, pat)).body;
      expect((await ask("PUT", `/api/maps/${id}`, pat, { ...map, design: null })).status).toBe(200);
      const { status, body } = await restore({ id, version: version.id }, pat);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.map.design.panels[0].blocks[1]).toEqual(closed("c2"));
      expect(await stored(id)).toEqual(design);
    });

    it("holds for the owner's own draft, and its preview draws what the markers stand for", async () => {
      const { id, mine, theirs, design } = await halfClosed();
      const url = `/api/maps/${id}/draft`;
      const { map } = (await ask("GET", `/api/maps/${id}`, pat)).body;
      const { slug, title, description, keywords, basemapId, noBasemap, view, groups } = map;
      const kept = { slug, title, description, keywords, basemapId, noBasemap, view, groups };
      const layers = [
        mine,
        { ...item(theirs), filter: RULE, interaction: { text: "{secret_grade}" } },
      ].map((l) => (typeof l === "string" ? item(l) : l));
      const doc = { ...kept, layers, design };
      const put = await ask("PUT", url, pat, { version: null, baseRevision: map.revision, doc });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      await close(theirs);
      const { draft } = (await ask("GET", url, pat)).body;
      expect(draft.doc.design.panels[0].blocks[1]).toEqual(closed("c2"));
      expect(draft.doc.layers[1]).toMatchObject({ layerId: theirs, filter: null });
      expect(JSON.stringify(draft.doc.layers)).not.toContain("secret_grade");

      const again = await ask("PUT", url, pat, {
        version: draft.version,
        baseRevision: map.revision,
        doc: draft.doc,
      });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      const preview = async (person: string) =>
        JSON.stringify((await ask("GET", `/api/map-drafts/${draft.id}/style.json`, person)).body);
      expect(await preview(ada)).toContain('"c2"');
      const own = await preview(pat);
      expect(own).toContain(mine);
      for (const hidden of [theirs, '"c2"', '"closed"', "terrain"]) {
        expect(own.replace('"closed":[]', "")).not.toContain(hidden);
      }
    });
  });

  it("doesn't show the picture of the layers it had before", async () => {
    const [mine, open] = [await managed(), await managed()];
    const map = await mapThen([mine], [mine, open]);
    await publish(map.id);
    const url = `/api/maps/${map.id}/thumbnail`;
    const sent = await ask("PUT", url, pat, PNG);
    expect(sent.status).toBe(200);
    const { thumbnailUrl } = await mapNow(map.id);
    expect((await api.app.request(thumbnailUrl)).status).toBe(200);
    const { body } = await restore(map, pat);
    expect(body.map).toMatchObject({ thumbnailUrl: null, panelThumbnailUrl: null });
    expect((await ask("GET", url, pat)).status).toBe(404);
    expect((await api.app.request(thumbnailUrl)).status).toBe(404);
    expect(await api.storage.get(`thumbnails/${thumbnailUrl.split("/").at(-1)}`)).toBeNull();
  });
});
