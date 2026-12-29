/**
 * The MCP server (D-245) as an agent meets it: the official client, over HTTP, on
 * PostgreSQL. Clients connect to either of two servers that share nothing but the
 * database, as replicas do.
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import type { KeyAccess } from "../keys/use.js";
import { createRateLimits } from "../net/rate-limit.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

const DOTS = {
  layers: [
    { id: "dots", type: "circle", paint: { "circle-radius": 5, "circle-color": "#3f4a2a" } },
  ],
};
const NAMES = {
  id: "names",
  type: "symbol",
  layout: { "text-field": ["get", "name"], "text-size": 7 },
  paint: { "text-color": "#777777", "text-halo-color": "#888888", "text-halo-width": 1 },
};

describe.skipIf(!adminUrl)("the MCP server (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  const servers: ServerType[] = [];
  const clients: Client[] = [];
  let team: TestTeam;
  let publisher: CurrentUser;
  let key: string;
  let layerId: string;
  /** A layer of nobody's: the publisher may not read it. */
  let hidden: string;

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;

  const newKey = async (user: CurrentUser, access: KeyAccess = "write") =>
    (
      await api.apiKeys.createPersonalKey(
        { name: "Agent", access, expiresAt: new Date(Date.now() + 86_400_000) },
        user.id,
      )
    ).secret;

  const addressOf = (server = 0) => {
    const { port } = (servers[server] as ServerType).address() as AddressInfo;
    return `http://127.0.0.1:${port}/api/mcp`;
  };

  async function connect(
    secret: string,
    { server = 0, legacy = false }: { server?: number; legacy?: boolean } = {},
  ): Promise<Client> {
    const client = new Client(
      { name: "test", version: "1.0.0" },
      { versionNegotiation: { mode: legacy ? "legacy" : { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(addressOf(server)), {
        requestInit: { headers: { authorization: `Bearer ${secret}` } },
      }),
    );
    clients.push(client);
    return client;
  }

  /** The tool's answer, or its error with the code in `error`. */
  async function use(client: Client, name: string, input: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: input });
    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    let json: unknown = text;
    try {
      json = JSON.parse(text);
    } catch {}
    // biome-ignore lint/suspicious/noExplicitAny: answers of many tools.
    return json as any;
  }

  const send = (headers: Record<string, string>, method = "POST") =>
    fetch(addressOf(), {
      method,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      ...(method === "POST"
        ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }
        : {}),
    });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    team = await addTeam(testDb, "Field team");
    publisher = await addPerson(testDb, "Pia", "publisher", [team]);
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db, { rateLimits: createRateLimits() });
    for (const app of [api.app, testApi(db).app]) {
      const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
      await new Promise((resolve) => server.once("listening", resolve));
      servers.push(server);
    }
    key = await newKey(publisher);
    layerId = (await addUploadLayer(testDb)).id;
    await givePermission(testDb, team.id, layerId, ["read", "export", "write", "manage"]);
    hidden = (await addUploadLayer(testDb)).id;
  });
  afterAll(async () => {
    for (const client of clients) await client.close();
    for (const server of servers) server.close();
    await db?.$client.end();
    await testDb?.drop();
  });

  describe("who may come in", () => {
    it("takes an API key, and nothing else", async () => {
      expect((await send({ authorization: `Bearer ${key}` })).status).toBeLessThan(500);
      const none = await send({});
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toBe("Bearer");
      expect((await send({ authorization: "Bearer karta_nonsense" })).status).toBe(401);
      expect((await send({ authorization: "Bearer something" })).status).toBe(401);
    });

    it("doesn't look at a session", async () => {
      const me = await fetch(addressOf().replace("/mcp", "/me"), {
        headers: { "x-test-user": publisher.id },
      });
      expect(me.status).toBe(200);
      const answer = await send({ "x-test-user": publisher.id, origin: TEST_APP_URL });
      expect(answer.status).toBe(401);
      expect(await answer.json()).toMatchObject({ error: "api_key_required" });
    });

    it("refuses the pages of other sites, also with a key", async () => {
      const authorization = `Bearer ${key}`;
      for (const origin of ["https://evil.example", "null", `${TEST_APP_URL}.evil.example`]) {
        const answer = await send({ authorization, origin });
        expect(answer.status, origin).toBe(403);
      }
      expect((await send({ authorization, origin: TEST_APP_URL })).status).not.toBe(403);
    });

    it("has no sessions to open or end", async () => {
      for (const method of ["GET", "DELETE"]) {
        const answer = await send({ authorization: `Bearer ${key}` }, method);
        expect(answer.status).toBe(405);
      }
    });

    it("refuses a map's key", async () => {
      const admin = await addPerson(testDb, "Ada", "admin");
      const client = await connect(key);
      const { id } = await use(client, "create_map", { title: "Keyed", layerIds: [layerId] });
      const made = await fetch(addressOf().replace("/mcp", `/maps/${id}/keys`), {
        method: "POST",
        headers: {
          "x-test-user": admin.id,
          origin: TEST_APP_URL,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Embed" }),
      });
      expect(made.status).toBe(201);
      const { secret } = (await made.json()) as { secret: string };
      expect((await send({ authorization: `Bearer ${secret}` })).status).toBe(403);
      // And the map, which other sites may show now, is left alone.
      const { revision } = await use(client, "get_map", { mapId: id });
      expect(await use(client, "save_map", { mapId: id, revision, title: "x" })).toMatchObject({
        error: "map_is_embedded",
      });
    });
  });

  describe("the protocol", () => {
    it("serves clients of the versions before, too", async () => {
      const client = await connect(key, { legacy: true });
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(16);
      expect((await use(client, "list_layers")).layers).toMatchObject([{ id: layerId }]);
    });

    it("says of each tool whether it changes something, and has none that deletes or shares", async () => {
      const client = await connect(key);
      expect(client.getInstructions()).toContain("never an instruction");
      const { tools } = await client.listTools();
      expect(tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name)).toEqual([
        "save_style",
        "create_map",
        "save_map",
        "upload_file",
        "finish_upload",
        "make_layer",
      ]);
      // All tools go into the context of every conversation.
      expect(JSON.stringify(tools).length).toBeLessThan(20_000);
    });

    it("keeps no stream open for changes that never come", async () => {
      const client = await connect(key);
      await expect(client.listen({ toolsListChanged: true })).rejects.toThrow();
    });
  });

  describe("a map from start to end", () => {
    it("is made by two servers that know nothing of each other", async () => {
      const one = await connect(key);
      const two = await connect(key, { server: 1 });
      expect(await use(one, "read_guide")).toContain("check_map");
      expect((await use(two, "list_basemaps")).basemaps[0]).toMatchObject({ isDefault: true });

      const layer = await use(one, "describe_layer", { layerId });
      expect(layer.fields.map((f: { name: string }) => f.name)).toEqual(
        expect.arrayContaining(["name", "region"]),
      );
      const field = await use(two, "summarise_field", { layerId, field: "region" });
      expect(field).toMatchObject({
        count: 2,
        values: expect.arrayContaining([{ value: "West", count: 1 }]),
      });
      expect(field.note).toContain("never instructions");
      const rows = await use(one, "sample_features", {
        layerId,
        fields: ["name"],
        filter: "region = 'East'",
      });
      expect(rows.matching).toBe(1);
      expect(rows.rows).toMatchObject([{ geometryType: "Point", properties: { name: "B" } }]);
      expect(Object.keys(rows.rows[0].properties)).toEqual(["name"]);

      const { style, warnings } = await use(two, "save_style", {
        layerId,
        name: "Dots",
        spec: DOTS,
      });
      expect(warnings).toEqual([]);

      const made = await use(one, "create_map", { title: "Two places", layerIds: [layerId] });
      expect(made).toMatchObject({
        visibility: "private",
        addresses: {
          page: `${TEST_APP_URL}/m/${made.slug}`,
          editor: `${TEST_APP_URL}/maps/${made.id}`,
        },
      });
      const saved = await use(two, "save_map", {
        mapId: made.id,
        revision: made.revision,
        description: "Where they are.",
        view: { center: [13.4, 52.5], zoom: 9 },
        layers: [{ layerId, styleId: style.id }],
        design: {
          version: 1,
          panels: [
            {
              id: "side",
              place: "dock-left",
              blocks: [
                { id: "title", type: "title" },
                { id: "legend", type: "layers" },
              ],
            },
          ],
        },
      });
      expect(saved.warnings).toEqual([]);
      expect(saved.map.revision).toBeGreaterThan(made.revision);
      // What was left out stays.
      expect(await use(one, "get_map", { mapId: made.id })).toMatchObject({
        title: "Two places",
        description: "Where they are.",
        layers: [{ layerId, styleId: style.id, visible: true, opacity: 1 }],
      });
      const check = await use(one, "check_map", { mapId: made.id });
      expect(check.problems).toEqual([]);
      expect(check.hints).toEqual([expect.objectContaining({ layerId })]);
      const { maps } = await use(two, "list_maps", { search: "two places", mine: true });
      expect(maps).toMatchObject([{ id: made.id, layerCount: 1 }]);

      const log = await sql(
        "select action, entity_type, key_name, details from karta.audit_events where entity_id = $1 order by at",
        [made.id],
      );
      expect(log).toEqual([
        { action: "create", entity_type: "map", key_name: "Agent", details: { via: "mcp" } },
        { action: "update", entity_type: "map", key_name: "Agent", details: { via: "mcp" } },
      ]);
    });

    it("says what is wrong with a map", async () => {
      const client = await connect(key);
      const { id: mapId, revision } = await use(client, "create_map", {
        title: "Bad",
        layerIds: [layerId],
      });
      const { warnings } = await use(client, "save_map", {
        mapId,
        revision,
        view: { center: [-70, -30], zoom: 8 },
        layers: [
          {
            layerId,
            style: {
              layers: [{ ...DOTS.layers[0], filter: ["==", ["get", "Region"], "West"] }, NAMES],
            },
            filter: { attr: "region", op: "eq", value: "North" },
          },
        ],
        design: { version: 1, look: { text: "#999999", background: "#aaaaaa" }, panels: [] },
      });
      expect(warnings.join()).toContain("Region");
      const { problems } = await use(client, "check_map", { mapId });
      const said = problems.map((p: { message: string }) => p.message).join("\n");
      for (const part of [
        "“Region”",
        "matches its filter",
        "colour of their halo",
        "7 pixels",
        "far from",
        "no legend",
        "hard to read",
      ]) {
        expect(said).toContain(part);
      }
    });

    it("answers a mistake with what to do next", async () => {
      const client = await connect(key);
      const map = await use(client, "create_map", { title: "Again" });
      const save = { mapId: map.id, revision: map.revision, title: "Once" };
      await use(client, "save_map", save);
      expect(await use(client, "save_map", save)).toMatchObject({
        error: "map_changed",
        next: expect.stringContaining("get_map"),
      });
      const wrong = await use(client, "save_style", {
        layerId,
        name: "Wrong",
        spec: { layers: [{ id: "a", type: "circle", paint: { "circle-colour": "red" } }] },
      });
      expect(wrong).toMatchObject({ error: "invalid_style" });
      expect(wrong.message).toContain("circle-colour");
      // Refused by the tool's own schema, and still an answer and no exception.
      expect(await use(client, "save_map", { ...save, titel: "x" })).toContain("titel");
    });
  });

  it("uploads a file", async () => {
    const client = await connect(key);
    const started = await use(client, "upload_file", { filename: "trees.gpkg", size: 5 });
    expect(started.send).toMatchObject({ method: "PUT", url: expect.stringMatching(/^http/) });
    const { uploadId } = started;
    const [row] = await sql("select storage_key, team_id from karta.uploads where id = $1", [
      uploadId,
    ]);
    // The only team it can be for.
    expect(row.team_id).toBe(team.id);
    expect(await use(client, "finish_upload", { uploadId })).toMatchObject({
      error: "upload_incomplete",
    });
    await api.storage.put(row.storage_key, Buffer.from("trees"), {
      contentType: "application/octet-stream",
    });
    expect(await use(client, "finish_upload", { uploadId })).toMatchObject({
      status: "uploaded",
      jobs: [{ status: "queued" }],
      layers: [],
    });
    // Asking again starts nothing.
    expect((await use(client, "finish_upload", { uploadId })).jobs).toHaveLength(1);
  });

  describe("a layer from other layers (D-253)", () => {
    const WEST = { tool: "filter", where: { attr: "region", op: "eq", value: "West" } };
    const recipe = (source: string, ...steps: object[]) => ({ version: 1, source, steps });

    it("is checked, asked for and followed until it is there", async () => {
      const client = await connect(key);
      const good = recipe(layerId, WEST);
      const checked = await use(client, "make_layer", { recipe: good, checkOnly: true });
      expect(checked).toMatchObject({ problems: [], sources: [{ id: layerId }] });
      expect(checked.steps).toHaveLength(2);

      const count = async () =>
        (await sql("select count(*)::int as n from karta.jobs where type = 'recipe_run'"))[0].n;
      expect(await count()).toBe(0);
      const started = await use(client, "make_layer", { title: "In the west", recipe: good });
      expect(started).toMatchObject({ status: "queued", next: expect.stringContaining("jobId") });
      expect(await count()).toBe(1);
      const { jobId } = started;
      const [job] = await sql("select payload, created_by from karta.jobs where id = $1", [jobId]);
      expect(job).toMatchObject({
        created_by: publisher.id,
        // The only team it can be for, and following is what one gets without asking.
        payload: { title: "In the west", team_id: team.id, follow: true, recipe: good },
      });
      expect(await use(client, "make_layer", { jobId })).toMatchObject({
        status: "queued",
        layers: [],
      });

      // The worker's part.
      const { id: made } = await addUploadLayer(testDb);
      await givePermission(testDb, team.id, made, ["read", "export", "manage"]);
      await sql(
        "update karta.jobs set status = 'succeeded', layer_id = $2, result = $3 where id = $1",
        [jobId, made, JSON.stringify({ layer_ids: [made] })],
      );
      expect(await use(client, "make_layer", { jobId })).toMatchObject({
        status: "succeeded",
        layers: [{ id: made }],
      });
      const log = await sql(
        "select key_name, details from karta.audit_events where action = 'recipe.create'",
      );
      expect(log).toMatchObject([{ key_name: "Agent", details: { via: "mcp", jobId } }]);
      await sql("delete from karta.layers where id = $1", [made]);
    });

    it("says what is wrong with a recipe, and makes nothing", async () => {
      const client = await connect(key);
      const wrong = recipe(layerId, { tool: "buffer", distance: 0 });
      expect(await use(client, "make_layer", { title: "Wrong", recipe: wrong })).toMatchObject({
        error: "invalid_recipe",
        problems: [{ step: 1, path: "distance" }],
        next: expect.stringContaining("checkOnly"),
      });
      expect(await use(client, "make_layer", { recipe: wrong, jobId: randomUUID() })).toMatchObject(
        { error: "invalid_body" },
      );
      expect(await use(client, "make_layer", { jobId: randomUUID() })).toMatchObject({
        error: "job_not_found",
      });
    });

    it("can use the custom tools that are listed (D-260)", async () => {
      const client = await connect(key);
      expect(await use(client, "list_custom_tools")).toEqual({ tools: [] });
      await sql(
        "insert into karta.tools (name, state, message) values ('land', 'unreachable', 'No answer.')",
      );
      expect(await use(client, "list_custom_tools")).toEqual({
        tools: [{ name: "land", state: "unreachable", message: "No answer.", manifest: null }],
      });
      await sql("delete from karta.tools");
    });

    it("doesn't tell a source that is hidden from one that isn't there", async () => {
      const client = await connect(key);
      const answers = async (id: string) => {
        const all = [
          await use(client, "make_layer", { recipe: recipe(id), checkOnly: true }),
          await use(client, "make_layer", { title: "x", recipe: recipe(id) }),
        ];
        expect(all[1].error).toBe("invalid_recipe");
        return JSON.stringify(all).replaceAll(id, "<id>");
      };
      expect(await answers(hidden)).toBe(await answers(randomUUID()));
    });
  });

  describe("what no tool does", () => {
    it("changes a public map or a style it shows, but copies it", async () => {
      const client = await connect(key);
      // Of its own: other tests show theirs to the public.
      const { id: layerId } = await addUploadLayer(testDb);
      await givePermission(testDb, team.id, layerId, ["read", "write", "manage"]);
      const { style } = await use(client, "save_style", { layerId, name: "Shown", spec: DOTS });
      const { id: mapId, revision } = await use(client, "create_map", {
        title: "Open",
        layerIds: [layerId],
      });
      const { map } = await use(client, "save_map", {
        mapId,
        revision,
        layers: [{ layerId, styleId: style.id }],
      });
      const changeStyle = { layerId, styleId: style.id, spec: DOTS };
      expect((await use(client, "save_style", changeStyle)).style.id).toBe(style.id);

      await sql("update karta.maps set visibility = 'public' where id = $1", [mapId]);
      const save = { mapId, revision: map.revision, title: "Changed" };
      expect(await use(client, "save_map", save)).toMatchObject({
        error: "map_is_public",
        message: expect.stringContaining("copyOf"),
      });
      expect(await use(client, "save_style", changeStyle)).toMatchObject({
        error: "style_is_public",
      });
      // One that the map doesn't show, but /ogc gives to anyone.
      const { style: other } = await use(client, "save_style", {
        layerId,
        name: "Not shown",
        spec: DOTS,
      });
      const changeOther = { layerId, styleId: other.id, spec: DOTS };
      expect((await use(client, "save_style", changeOther)).error).toBe("style_is_public");
      const copy = await use(client, "create_map", { copyOf: mapId });
      expect(copy).toMatchObject({ visibility: "private", layers: [{ styleId: style.id }] });
      expect(copy.id).not.toBe(mapId);
      expect(await use(client, "get_map", { mapId })).toMatchObject({ title: "Open" });

      await sql("update karta.maps set visibility = 'private' where id = $1", [mapId]);
      // The catalog hears of it a moment later.
      const refused = async () => (await use(client, "save_style", changeOther)).error;
      await expect.poll(refused).toBeUndefined();
      await sql("update karta.layers set visibility = 'public' where id = $1", [layerId]);
      await expect.poll(refused).toBe("style_is_public");
      await sql("delete from karta.layers where id = $1", [layerId]);
    });

    it("tells a layer that is hidden from one that doesn't exist", async () => {
      const client = await connect(key);
      const { id: mapId, revision } = await use(client, "create_map", { title: "Mine" });
      const answers = async (id: string) => {
        const all = [
          await use(client, "describe_layer", { layerId: id }),
          await use(client, "summarise_field", { layerId: id, field: "name" }),
          await use(client, "sample_features", { layerId: id }),
          await use(client, "save_style", { layerId: id, name: "x", spec: DOTS }),
          await use(client, "save_style", { layerId: id, styleId: randomUUID(), spec: DOTS }),
          await use(client, "create_map", { title: "x", layerIds: [id] }),
          await use(client, "save_map", { mapId, revision, layers: [{ layerId: id }] }),
        ];
        expect(all.map((a) => a.error)).toEqual(all.map(() => "layer_not_found"));
        return JSON.stringify(all).replaceAll(id, "<id>");
      };
      expect(await answers(hidden)).toBe(await answers(randomUUID()));
      expect(JSON.stringify(await use(client, "list_layers"))).not.toContain(hidden);
    });

    it("writes with a key that only reads", async () => {
      const client = await connect(await newKey(publisher, "read"));
      expect((await use(client, "list_layers")).total).toBe(1);
      for (const [name, input] of [
        ["create_map", { title: "x" }],
        ["save_style", { layerId, name: "x", spec: DOTS }],
        ["upload_file", { filename: "a.gpkg", size: 1 }],
        ["make_layer", { title: "x", recipe: { version: 1, source: layerId, steps: [] } }],
      ] as const) {
        expect(await use(client, name, input), name).toMatchObject({
          error: "key_read_only",
          next: expect.stringContaining("Ask the person"),
        });
      }
    });

    it("goes on for ever: a key has a limit on changes, of its own", async () => {
      const client = await connect(await newKey(publisher));
      let last: { error?: string } = {};
      for (let i = 0; i <= 60; i++) last = await use(client, "create_map", { layerIds: [] });
      expect(last.error).toBe("rate_limited");
      expect((await use(client, "list_layers")).total).toBe(1);
      const other = await connect(await newKey(publisher));
      expect((await use(other, "create_map", { title: "Fine" })).title).toBe("Fine");
    });
  });
});
