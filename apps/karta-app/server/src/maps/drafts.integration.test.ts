/** Drafts of maps and their preview (D-207), through the whole /api. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { JobEventHub } from "../jobs/events.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { DRAFTS_CHANNEL, DraftEvents } from "./draft-events.js";
import { createMapDraftService } from "./drafts.js";
import { createMapService } from "./service.js";

describe.skipIf(!adminUrl)("map drafts (integration, D-207)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let hub: JobEventHub;
  let team: TestTeam;
  let ada: string;
  let ed: string;
  let vic: string;
  let open: { id: string };
  let secret: { id: string };

  async function ask(method: string, path: string, person: string, json?: unknown) {
    const res = await api.app.request(path, {
      method,
      headers: {
        origin: TEST_APP_URL,
        "x-test-user": person,
        "content-type": "application/json",
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: answers of many shapes.
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as any };
  }

  async function newMap(person: string, layerIds: string[]) {
    const { body } = await ask("POST", "/api/maps", person, { title: "City", layerIds });
    return body.map;
  }

  // biome-ignore lint/suspicious/noExplicitAny: a map as the API gives it.
  const docOf = (map: any, changes: Record<string, unknown> = {}) => ({
    slug: map.slug,
    title: map.title,
    description: map.description,
    keywords: map.keywords,
    basemapId: map.basemapId,
    noBasemap: map.noBasemap,
    view: map.view,
    // biome-ignore lint/suspicious/noExplicitAny: a layer as the API gives it.
    layers: map.layers.map(({ layerId, styleId, visible, opacity, groupId, filter }: any) => ({
      layerId,
      styleId,
      visible,
      opacity,
      groupId,
      filter,
    })),
    groups: map.groups,
    ...changes,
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
    vic = (await addPerson(testDb, "Vic", "editor", [team])).id;
    db = createDb(testDb.urlFor("karta_app"), "5s");
    api = testApi(db);
    hub = new JobEventHub({
      listenUrl: testDb.urlFor("karta_app"),
      also: { [DRAFTS_CHANNEL]: (payload) => api.draftEvents.receive(payload) },
    });
    await hub.start();
    open = await addUploadLayer(testDb);
    secret = await addUploadLayer(testDb);
    await givePermission(testDb, team.id, open.id, ["read"]);
  });

  afterAll(async () => {
    await hub?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });

  it("keeps one draft per map and person, and refuses a write that missed another", async () => {
    const map = await newMap(ed, [open.id]);
    const url = `/api/maps/${map.id}/draft`;
    expect((await ask("GET", url, ed)).body).toEqual({ draft: null });
    // Not fit to save yet: that is what a draft is for.
    const doc = docOf(map, { title: "" });
    const first = await ask("PUT", url, ed, { version: null, baseRevision: map.revision, doc });
    expect(first.status).toBe(200);
    expectDocumented("putMapDraft", 200, first.body);
    const got = await ask("GET", url, ed);
    expectDocumented("getMapDraft", 200, got.body);
    expect(got.body.draft).toMatchObject({ version: 1, baseRevision: map.revision, doc });

    const next = { version: 1, baseRevision: map.revision, doc: null };
    expect((await ask("PUT", url, ed, next)).body.version).toBe(2);
    for (const version of [1, null]) {
      expect(await ask("PUT", url, ed, { ...next, version })).toMatchObject({
        status: 409,
        body: { error: "draft_changed" },
      });
    }
    // An admin's draft of the same map is another one.
    expect((await ask("GET", url, ada)).body).toEqual({ draft: null });
    // Nothing of it is on the map, nor in the audit log.
    expect((await ask("GET", `/api/maps/${map.id}`, ed)).body.map.title).toBe("City");
    const { rows } = await testDb.query(
      "superuser",
      "select action from karta.audit_events where entity_id = $1",
      [map.id],
    );
    expect(rows.map((r: { action: string }) => r.action)).toEqual(["create"]);
  });

  it("shows an owner under a row rule the picture they sent, not an admin's (D-223)", async () => {
    const { id: ruled } = await addUploadLayer(testDb);
    await testDb.query(
      "superuser",
      `insert into karta.permissions (team_id, layer_id, action, row_filter)
       values ($1, $2, 'read', '{"attr":"region","op":"eq","value":"West"}')`,
      [team.id, ruled],
    );
    const map = await newMap(ed, [ruled]);
    const url = `/api/maps/${map.id}/thumbnail`;
    const send = (person: string) =>
      api.app.request(url, {
        method: "PUT",
        headers: { origin: TEST_APP_URL, "x-test-user": person, "content-type": "image/png" },
        body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]),
      });
    const see = async (person: string) =>
      (await api.app.request(url, { headers: { "x-test-user": person } })).status;
    expect((await send(ed)).status).toBe(200);
    expect(await see(ed)).toBe(200);
    expect((await send(ada)).status).toBe(200);
    expect(await see(ed)).toBe(404);
    expect(await see(ada)).toBe(200);
    expect((await send(ed)).status).toBe(200);
    expect(await see(ed)).toBe(200);
  });

  it("refuses what isn't a map, and one that is too large", async () => {
    const map = await newMap(ed, []);
    const url = `/api/maps/${map.id}/draft`;
    const put = (doc: unknown) => ask("PUT", url, ed, { version: null, baseRevision: 1, doc });
    expect((await put({ title: "x" })).body.error).toBe("invalid_body");
    expect((await put(docOf(map, { extra: 1 }))).body.error).toBe("invalid_body");
    const huge = await put(docOf(map, { description: "x".repeat(1_100_000) }));
    expect(huge).toMatchObject({ status: 413, body: { error: "body_too_large" } });
  });

  it("draws the draft, not the saved map, and visitors get the saved one", async () => {
    const map = await newMap(ada, [open.id]);
    await ask("POST", `/api/maps/${map.id}/visibility`, ada, { visibility: "public" });
    const doc = docOf(map, { title: "Draft city", noBasemap: true });
    doc.layers[0].opacity = 0.5;
    doc.layers.push({ layerId: secret.id, styleId: null, visible: true, opacity: 1 });
    const { body } = await ask("PUT", `/api/maps/${map.id}/draft`, ada, {
      version: null,
      baseRevision: map.revision,
      doc,
    });
    const { body: style } = await ask("GET", `/api/map-drafts/${body.id}/style.json`, ada);
    expect(style.name).toBe("Draft city");
    expect(style.metadata["karta:mapSlug"]).toBe(map.slug);
    expect(style.metadata["karta:draft"]).toEqual({
      version: 1,
      unsaved: true,
      closed: [],
      hidden: 0,
    });
    const [first, second] = style.metadata["karta:layers"];
    expect(first).toMatchObject({ layerId: open.id, opacity: 0.5 });
    // Search goes through the saved map, which doesn't have it yet.
    expect(second).toMatchObject({ layerId: secret.id, searchable: false });
    for (const source of Object.values(style.sources) as { tiles?: string[] }[]) {
      expect(source.tiles?.[0]).toContain(`?map=${map.slug}`);
    }

    const published = await api.app.request(`/pub/maps/${map.slug}/style.json`);
    const visitors = await published.text();
    expect(visitors).not.toContain("Draft city");
    expect(visitors).not.toContain(secret.id);
  });

  it("is the visitor's style once saved, but for the draft's own note", async () => {
    const map = await newMap(ada, [open.id]);
    await ask("POST", `/api/maps/${map.id}/visibility`, ada, { visibility: "public" });
    const doc = docOf(map, { title: "The same", noBasemap: true, description: "Hello" });
    const url = `/api/maps/${map.id}/draft`;
    const { body } = await ask("PUT", url, ada, { version: null, baseRevision: 1, doc });
    const preview = async () => {
      const { body: style } = await ask("GET", `/api/map-drafts/${body.id}/style.json`, ada);
      const { "karta:draft": note, ...metadata } = style.metadata;
      return { note, style: { ...style, metadata } };
    };
    const before = await preview();
    const saved = await ask("PUT", `/api/maps/${map.id}`, ada, { ...doc, revision: map.revision });
    expect(saved.status).toBe(200);
    const visitors = await (await api.app.request(`/pub/maps/${map.slug}/style.json`)).json();
    expect(before.style).toEqual(visitors);
    await ask("PUT", url, ada, { version: 1, baseRevision: 2, doc: null });
    const after = await preview();
    expect(after.note.unsaved).toBe(false);
    expect(after.style).toEqual(visitors);
  });

  it("reads with the reader's own rights, and leaves out what they can't", async () => {
    const map = await newMap(ed, [open.id]);
    const doc = docOf(map);
    // Someone may put any id into a draft; it opens nothing.
    doc.layers.push({ layerId: secret.id, styleId: null, visible: true, opacity: 1 });
    const { body } = await ask("PUT", `/api/maps/${map.id}/draft`, ed, {
      version: null,
      baseRevision: 1,
      doc,
    });
    const { body: style } = await ask("GET", `/api/map-drafts/${body.id}/style.json`, ed);
    expect(JSON.stringify(style)).not.toContain(secret.id);
    expect(style.metadata["karta:draft"].hidden).toBe(1);
    // Vic reads public maps and his own, not this one; Ada may edit every map.
    expect((await ask("GET", `/api/map-drafts/${body.id}/style.json`, vic)).status).toBe(404);
    expect((await ask("GET", `/api/map-drafts/${body.id}/events`, vic)).status).toBe(404);
    const whole = await ask("GET", `/api/map-drafts/${body.id}/style.json`, ada);
    expect(whole.body.metadata["karta:draft"].hidden).toBe(0);
  });

  it("names the layers of a public map that visitors don't get", async () => {
    const map = await newMap(ada, [open.id]);
    await ask("POST", `/api/maps/${map.id}/visibility`, ada, { visibility: "public" });
    await testDb.query("superuser", "update karta.maps set opened_layer_ids = '{}' where id = $1", [
      map.id,
    ]);
    const { body } = await ask("PUT", `/api/maps/${map.id}/draft`, ada, {
      version: null,
      baseRevision: 1,
      doc: null,
    });
    const { body: style } = await ask("GET", `/api/map-drafts/${body.id}/style.json`, ada);
    expect(style.metadata["karta:draft"].closed).toEqual([map.layers[0].layer.title]);
  });

  /** Opens the stream; `until` reads on until the text has arrived. */
  async function listen(id: string, person: string) {
    const controller = new AbortController();
    const res = await api.app.request(`/api/map-drafts/${id}/events`, {
      headers: { "x-test-user": person },
      signal: controller.signal,
    });
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no body");
    let text = "";
    const until = async (needle: string) => {
      const late = setTimeout(() => void reader.cancel(), 3000);
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      clearTimeout(late);
      expect(text).toContain(needle);
    };
    const ended = async () => {
      while (!(await reader.read()).done);
    };
    return { until, ended, close: () => reader.cancel() };
  }

  it("says every new version, wherever it was written, and where the editor looks", async () => {
    const map = await newMap(ed, []);
    const url = `/api/maps/${map.id}/draft`;
    const { body } = await ask("PUT", url, ed, { version: null, baseRevision: 1, doc: null });
    const stream = await listen(body.id, ed);
    await stream.until('data: {"version":1}');
    // Another process writes: only PostgreSQL tells this one.
    const other = createDb(testDb.urlFor("karta_app"), "5s");
    try {
      const drafts = createMapDraftService(other, createMapService(other));
      await drafts.put(
        map.id,
        { version: 1, baseRevision: 1, doc: null },
        { id: ed, isAdmin: false, teamIds: [], unreadable: async () => [], key: undefined },
      );
    } finally {
      await other.$client.end();
    }
    await stream.until('data: {"version":2}');
    const view = { center: [1, 2], zoom: 3, bearing: 0, pitch: 0 };
    expect((await ask("POST", `/api/map-drafts/${body.id}/camera`, ed, { view })).status).toBe(204);
    await stream.until(`event: camera\ndata: ${JSON.stringify(view)}`);
    // Not from someone else's editor.
    expect((await ask("POST", `/api/map-drafts/${body.id}/camera`, ada, { view })).status).toBe(
      404,
    );
    // After a break nothing is missed.
    await testDb.query("superuser", "update karta.map_drafts set version = 9 where id = $1", [
      body.id,
    ]);
    api.draftEvents.missed();
    await stream.until('data: {"version":9}');
    await stream.close();
  });

  it("ends the stream when the right to the map is taken away", async () => {
    const map = await newMap(ed, []);
    const url = `/api/maps/${map.id}/draft`;
    const { body } = await ask("PUT", url, ed, { version: null, baseRevision: 1, doc: null });
    const stream = await listen(body.id, ed);
    await stream.until('data: {"version":1}');
    await testDb.query("superuser", "update karta.maps set owner_id = $2 where id = $1", [
      map.id,
      ada,
    ]);
    api.draftEvents.missed();
    await stream.until("event: gone");
    await stream.ended();
    expect((await ask("PUT", url, ed, { version: 1, baseRevision: 1, doc: null })).status).toBe(
      404,
    );
  });

  it("deletes drafts nobody touched for 30 days", async () => {
    const drafts = createMapDraftService(db, createMapService(db));
    const ids: string[] = [];
    for (const days of [29, 31]) {
      const map = await newMap(ed, []);
      const { body } = await ask("PUT", `/api/maps/${map.id}/draft`, ed, {
        version: null,
        baseRevision: 1,
        doc: null,
      });
      ids.push(body.id);
      await testDb.query(
        "superuser",
        "update karta.map_drafts set updated_at = now() - make_interval(days => $2) where id = $1",
        [body.id, days],
      );
    }
    expect(await drafts.deleteOld()).toBe(1);
    const { rows } = await testDb.query(
      "superuser",
      "select id from karta.map_drafts where id = any($1)",
      [ids],
    );
    expect(rows).toEqual([{ id: ids[0] }]);
  });
});

describe("DraftEvents", () => {
  it("gives a draft's events to its listeners only, and ignores nonsense", () => {
    const events = new DraftEvents();
    const heard: unknown[] = [];
    const stop = events.subscribe("a", (event) => heard.push(event));
    events.receive('{"draft":"a","version":2}');
    events.receive('{"draft":"b","version":3}');
    events.receive("nonsense");
    events.receive(undefined);
    events.missed();
    stop();
    events.receive('{"draft":"a","version":4}');
    expect(heard).toEqual([{ draft: "a", version: 2 }, null]);
  });
});
