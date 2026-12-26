/**
 * The styles of several layers in one answer (D-226): `GET /api/layers` with
 * `id` and `include=styles`, through the whole /api. Each person gets the
 * styles of the layers they read and of no other, as one request per layer gives.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

const WEST = { attr: "region", op: "eq", value: "West" };

describe.skipIf(!adminUrl)("the styles of several layers at once (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let admin: string;
  let mia: string;
  let vic: string;
  let noOne: string;
  /** Read whole by Planners (Mia), by rows by Readers (Vic). */
  let open: string;
  /** Read by Planners only. */
  let planned: string;
  /** Read by no team. */
  let closed: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    const planners = await addTeam(testDb, "Planners");
    const readers = await addTeam(testDb, "Readers");
    admin = (await addPerson(testDb, "Ada", "admin")).id;
    mia = (await addPerson(testDb, "Mia", "publisher", [planners])).id;
    vic = (await addPerson(testDb, "Vic", "viewer", [readers])).id;
    noOne = (await addPerson(testDb, "Nor", "viewer")).id;
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
    open = (await addUploadLayer(testDb)).id;
    planned = (await addUploadLayer(testDb)).id;
    closed = (await addUploadLayer(testDb)).id;
    await givePermission(testDb, planners.id, open, ["read", "manage"]);
    await givePermission(testDb, planners.id, planned, ["read"]);
    await givePermission(testDb, readers.id, open, ["read"], WEST);
    for (const id of [open, planned, closed]) {
      expect((await call(`/layers/${id}/styles`, admin, "POST", { name: "Second" })).status).toBe(
        201,
      );
    }
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  async function call(path: string, who: string, method = "GET", body?: unknown) {
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        origin: TEST_APP_URL,
        "x-test-user": who,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
    const json: any = text ? JSON.parse(text) : undefined;
    return { status: res.status, body: json };
  }

  const all = () => [open, planned, closed].join(",");
  /** The styles by layer id, as the list gives them to `who`. */
  async function listed(who: string, query = `id=${all()}&include=styles`) {
    const res = await call(`/layers?${query}`, who);
    expect(res.status).toBe(200);
    return res;
  }
  const byLayer = (body: { layers: { id: string; styles?: unknown }[] }) =>
    Object.fromEntries(body.layers.map((layer) => [layer.id, layer.styles]));

  it("gives an admin the styles of each layer, as the layer's own list does", async () => {
    const res = await listed(admin);
    expectDocumented("listLayers", 200, res.body);
    expect(res.body.total).toBe(3);
    const styles = byLayer(res.body);
    expect(Object.keys(styles).sort()).toEqual([open, planned, closed].sort());
    for (const id of [open, planned, closed]) {
      const own = (await call(`/layers/${id}/styles`, admin)).body.styles;
      expect(own).toHaveLength(2);
      expect(own[0].isDefault).toBe(true);
      expect(styles[id]).toEqual(own);
    }
  });

  it("gives everyone else only the styles of the layers they read", async () => {
    for (const [who, readable] of [
      [mia, [open, planned]],
      [vic, [open]],
      [noOne, []],
    ] as const) {
      const res = await listed(who);
      expectDocumented("listLayers", 200, res.body);
      const styles = byLayer(res.body);
      expect(Object.keys(styles).sort()).toEqual([...readable].sort());
      expect(res.body.total).toBe(readable.length);
      // Nothing of the others, in any part of the answer.
      for (const id of [open, planned, closed]) {
        const one = await call(`/layers/${id}/styles`, who);
        if (readable.includes(id as never)) {
          expect(one.status).toBe(200);
          expect(styles[id]).toEqual(one.body.styles);
        } else {
          expect(one.status).toBe(404);
          expect(JSON.stringify(res.body)).not.toContain(id);
        }
      }
    }
  });

  it("leaves the styles out unless they are asked for, and counts a map's choice", async () => {
    const plain = await listed(admin, `id=${open}`);
    expect(plain.body.layers).toHaveLength(1);
    expect(plain.body.layers[0]).not.toHaveProperty("styles");
    const everything = await listed(admin, "include=styles");
    expect(everything.body.layers.length).toBeGreaterThanOrEqual(3);
    expect(everything.body.layers.every((l: { styles?: unknown[] }) => l.styles)).toBe(true);

    const [, second] = byLayer((await listed(admin)).body)[open] as { id: string }[];
    const map = await call("/maps", admin, "POST", { title: "Uses it", layerIds: [open] });
    expect(map.status).toBe(201);
    const { layers: _, ...rest } = map.body.map;
    const saved = await call(`/maps/${map.body.map.id}`, admin, "PUT", {
      slug: rest.slug,
      title: rest.title,
      description: rest.description,
      basemapId: rest.basemapId,
      noBasemap: rest.noBasemap,
      view: rest.view,
      revision: rest.revision,
      layers: [{ layerId: open, styleId: second?.id, visible: true, opacity: 1 }],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const after = byLayer((await listed(admin)).body)[open] as { id: string; usedBy: number }[];
    expect(after.find((style) => style.id === second?.id)?.usedBy).toBe(1);
    expect(after).toEqual((await call(`/layers/${open}/styles`, admin)).body.styles);
  });

  it("pages with the styles, and refuses ids that are none", async () => {
    const page = await listed(admin, `id=${all()}&include=styles&limit=2&sort=created`);
    expect(page.body.layers.map((l: { id: string }) => l.id)).toEqual([open, planned]);
    expect(page.body.total).toBe(3);
    expect(byLayer(page.body)[planned]).toHaveLength(2);

    expect((await listed(admin, `id=${randomUUID()}&include=styles`)).body).toEqual({
      layers: [],
      total: 0,
    });
    expect((await call("/layers?id=parks", admin)).status).toBe(400);
    expect((await call("/layers?include=everything", admin)).status).toBe(400);
    const many = Array.from({ length: 101 }, () => randomUUID()).join(",");
    expect((await call(`/layers?id=${many}`, admin)).status).toBe(400);
  });
});
