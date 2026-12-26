/**
 * The list of maps in pages (D-226): `GET /api/maps` with `limit`, `offset`,
 * `q`, `sort` and its filters, through the whole /api. A page holds only maps
 * the caller reads, `total` counts only those, and a request without any of
 * this answers as it always did.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

interface Listed {
  id: string;
  title: string;
}

describe.skipIf(!adminUrl)("the list of maps in pages (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let admin: string;
  let mia: string;
  let vic: string;
  /** By title. Ada's: Allotments (public), Bus stops (public, not listed), Cycle paths. Mia's: Dunes, Zoning. */
  const ids: Record<string, string> = {};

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

  async function make(title: string, who: string, more: Record<string, unknown> = {}) {
    const made = await call("/maps", who, "POST", { title });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.map.id as string;
    ids[title] = id;
    if (Object.keys(more).length > 0) {
      expect((await call(`/maps/${id}`, who, "PATCH", more)).status).toBe(200);
    }
    return id;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    const planners = await addTeam(testDb, "Planners");
    admin = (await addPerson(testDb, "Ada", "admin")).id;
    mia = (await addPerson(testDb, "Mia", "publisher", [planners])).id;
    vic = (await addPerson(testDb, "Vic", "viewer")).id;
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);

    // Made in this order, so "most recently changed first" is the reverse.
    await make("Cycle paths", admin, { description: "Where to ride", keywords: ["transport"] });
    await make("Zoning", mia, { keywords: ["Planning"] });
    const open = await make("Allotments", admin);
    await make("Dunes", mia, { description: "A plan for the coast" });
    const unlisted = await make("Bus stops", admin, { keywords: ["transport"] });
    for (const id of [open, unlisted]) {
      const res = await call(`/maps/${id}/visibility`, admin, "POST", { visibility: "public" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const res = await call(`/maps/${unlisted}/listing`, admin, "PUT", { listed: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  async function list(query: string, who = admin) {
    const res = await call(`/maps${query ? `?${query}` : ""}`, who);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented("listMaps", 200, res.body);
    return {
      titles: (res.body.maps as Listed[]).map((map) => map.title),
      total: res.body.total as number,
      body: res.body,
    };
  }

  it("answers every map without a limit, in the order it always had", async () => {
    const all = await list("");
    expect(all.total).toBe(5);
    expect(all.titles).toHaveLength(5);
    // Most recently changed first, as `sort=-updated` gives them too.
    const times = (all.body.maps as { updatedAt: string }[]).map((map) => map.updatedAt);
    expect(times).toEqual([...times].sort().reverse());
    expect((await list("sort=-updated")).titles).toEqual(all.titles);
    // Empty parameters count as absent, and one the list doesn't know is passed over.
    expect((await list("q=&limit=&sort=")).titles).toEqual(all.titles);
    expect((await list("page=2&_=1766700000")).titles).toEqual(all.titles);
  });

  it("pages, with the total of what matches", async () => {
    const byTitle = ["Allotments", "Bus stops", "Cycle paths", "Dunes", "Zoning"];
    expect(await list("sort=title&limit=2")).toMatchObject({
      titles: byTitle.slice(0, 2),
      total: 5,
    });
    expect((await list("sort=title&limit=2&offset=2")).titles).toEqual(byTitle.slice(2, 4));
    expect(await list("sort=title&limit=2&offset=4")).toMatchObject({
      titles: ["Zoning"],
      total: 5,
    });
    expect(await list("sort=title&limit=2&offset=6")).toMatchObject({ titles: [], total: 5 });
    expect((await list("sort=-title&limit=1")).titles).toEqual(["Zoning"]);
    expect((await list("sort=owner&limit=5")).titles.slice(0, 3).sort()).toEqual(
      byTitle.slice(0, 3),
    );
    expect((await list("sort=created")).titles[0]).toBe("Cycle paths");
    expect((await list("sort=layers")).titles).toHaveLength(5);
  });

  it("searches the title, the description and the keywords, whatever the case", async () => {
    expect((await list("q=PLAN&sort=title")).titles).toEqual(["Dunes", "Zoning"]);
    expect(await list("q=transport&sort=title&limit=1")).toMatchObject({
      titles: ["Bus stops"],
      total: 2,
    });
    expect((await list("q=allot")).titles).toEqual(["Allotments"]);
    // `%` and `_` are taken as they are.
    expect((await list("q=%25")).total).toBe(0);
  });

  it("filters by owner, visibility, the catalogue and what the caller may change", async () => {
    expect((await list("owner=me&sort=title")).titles).toEqual([
      "Allotments",
      "Bus stops",
      "Cycle paths",
    ]);
    expect((await list("owner=others&sort=title")).titles).toEqual(["Dunes", "Zoning"]);
    expect((await list("owner=me&sort=title", mia)).titles).toEqual(["Dunes", "Zoning"]);
    expect((await list("visibility=public&sort=title")).titles).toEqual([
      "Allotments",
      "Bus stops",
    ]);
    expect((await list("visibility=private&sort=title")).total).toBe(3);
    expect((await list("visibility=public&listed=false")).titles).toEqual(["Bus stops"]);
    expect((await list("visibility=public&listed=true")).titles).toEqual(["Allotments"]);
    expect((await list("editable=true")).total).toBe(5);
    expect((await list("editable=true&sort=title", mia)).titles).toEqual(["Dunes", "Zoning"]);
    expect((await list("editable=false&sort=title", mia)).titles).toEqual([
      "Allotments",
      "Bus stops",
    ]);
  });

  it("gives everyone else only the maps they read, on every page", async () => {
    // Mia: her own two and the two public ones. Vic: the public ones.
    for (const [who, readable] of [
      [mia, ["Allotments", "Bus stops", "Dunes", "Zoning"]],
      [vic, ["Allotments", "Bus stops"]],
    ] as const) {
      const whole = await list("sort=title", who);
      expect(whole.titles).toEqual(readable);
      expect(whole.total).toBe(readable.length);
      const seen: string[] = [];
      for (let offset = 0; offset < 6; offset += 2) {
        const page = await list(`sort=title&limit=2&offset=${offset}`, who);
        expect(page.total).toBe(readable.length);
        seen.push(...page.titles);
      }
      expect(seen).toEqual(readable);
      // Nor by searching for it, by filtering, or by counting.
      expect(await list("q=cycle", who)).toMatchObject({ titles: [], total: 0 });
      expect((await list("q=ride", who)).total).toBe(0);
      expect((await list("visibility=private&owner=others", who)).total).toBe(0);
      expect(JSON.stringify(whole.body)).not.toContain(ids["Cycle paths"]);
      expect((await call(`/maps/${ids["Cycle paths"]}`, who)).status).toBe(404);
    }
    expect((await list("q=dunes", vic)).total).toBe(0);
  });

  it("refuses a limit, a sort or a filter that is none", async () => {
    for (const query of [
      "limit=0",
      "limit=201",
      "limit=many",
      "offset=-1",
      "sort=slug",
      "owner=ada",
      "visibility=secret",
      "listed=yes",
      "editable=1",
    ]) {
      const res = await call(`/maps?${query}`, admin);
      expect(`${query}: ${res.status} ${res.body?.error}`).toBe(`${query}: 400 invalid_query`);
    }
  });
});
