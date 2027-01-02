/**
 * The changes that run again after a deadlock (D-169): each is made to lose one,
 * after its work and before its commit, and must then be done once and whole.
 */
import { randomUUID } from "node:crypto";
import { DatabaseError } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { setupDatabase } from "../db/setup.js";
import { allStartingStyles } from "../registry/starting-styles.js";
import { TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createDb, type Db } from "./client.js";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8z"/></svg>';

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;

describe.skipIf(!adminUrl)("changes that lose a deadlock (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let ada: CurrentUser;
  /** Transactions still to be ended as PostgreSQL ends one that loses. */
  let losing = 0;
  let runs = 0;

  const sql = async (text: string, params?: unknown[]): Promise<Json[]> =>
    (await testDb.query("superuser", text, params)).rows;

  async function send(method: string, path: string, body?: unknown, headers = {}): Promise<Json> {
    const form = body instanceof FormData;
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        origin: TEST_APP_URL,
        "x-test-user": ada.id,
        ...(form || body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, text).toBeLessThan(300);
    return text ? JSON.parse(text) : undefined;
  }

  /** Sends the change while every first transaction of it is lost. */
  async function losingOnce(...args: Parameters<typeof send>): Promise<Json> {
    losing = 1;
    runs = 0;
    const body = await send(...args);
    expect(losing, "it was never lost").toBe(0);
    expect(runs).toBeGreaterThan(1);
    return body;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    ada = await addPerson(testDb, "Ada", "admin");
    db = createDb(testDb.urlFor("karta_app"), "10s");
    const lossy: Db = Object.create(db, {
      transaction: {
        value: (work: Parameters<Db["transaction"]>[0]) =>
          db.transaction(async (tx) => {
            runs++;
            const result = await work(tx);
            if (losing > 0) {
              losing--;
              const error = new DatabaseError("deadlock detected", 0, "error");
              error.code = "40P01";
              throw error;
            }
            return result;
          }),
      },
    });
    api = testApi(lossy);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("starts an upload once", async () => {
    await losingOnce("POST", "/uploads", {
      filename: "a.geojson",
      size: 200 * 1024 ** 2,
      contentType: "application/geo+json",
    });
    expect(await sql("select status from karta.uploads")).toEqual([{ status: "pending" }]);
    expect(api.storage.multipart.size).toBe(1);
  });

  it("saves a feature edit and an export once", async () => {
    const table = `d_${randomUUID().slice(0, 8)}`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${table} (karta_fid bigserial primary key, name text, geom geometry(Point, 4326));
       grant select, insert, update, delete on karta_data.${table} to karta_app;
       grant usage on sequence karta_data.${table}_karta_fid_seq to karta_app;`,
    );
    const { rows } = await testDb.query(
      "karta_worker",
      "select karta.register_layer('upload', 'karta_data', $1, 'geom', null, $1, $2::jsonb, null) as id",
      [table, JSON.stringify(allStartingStyles())],
    );
    const id = rows[0].id;
    await losingOnce("POST", `/layers/${id}/items`, {
      properties: { name: "A" },
      geometry: { type: "Point", coordinates: [1, 2] },
    });
    expect(await sql(`select name from karta_data.${table}`)).toEqual([{ name: "A" }]);
    expect(await sql("select action from karta.feature_edits")).toEqual([{ action: "insert" }]);

    await losingOnce("POST", `/layers/${id}/exports`, { format: "gpkg" });
    expect(await sql("select count(*)::int as n from karta.exports")).toEqual([{ n: 1 }]);
    expect(await sql("select count(*)::int as n from karta.jobs where type = 'export'")).toEqual([
      { n: 1 },
    ]);
  });

  it("changes sprite sets and their icons once", async () => {
    const { spriteSet } = await send("POST", "/sprite-sets", { name: "Signs" });
    const form = new FormData();
    form.append("file", new File([SVG], "bus.svg", { type: "image/svg+xml" }));
    const { icons } = await losingOnce("POST", `/sprite-sets/${spriteSet.id}/icons`, form);
    expect(icons).toHaveLength(1);
    // Its file is still there: only a change that failed for good takes it away.
    expect([...api.storage.bodies.keys()].filter((k) => k.endsWith(".svg"))).toHaveLength(1);
    await losingOnce("PATCH", `/sprite-sets/${spriteSet.id}/icons/${icons[0].id}`, {
      name: "tram",
    });
    await losingOnce("PATCH", `/sprite-sets/${spriteSet.id}`, { name: "Stops" });
    expect(await sql("select name from karta.icons")).toEqual([{ name: "tram" }]);
    await losingOnce("DELETE", `/sprite-sets/${spriteSet.id}`);
    expect(await sql("select name from karta.icons")).toEqual([]);
  });

  it("deletes a basemap that a map being saved is about to show", async () => {
    const basemap = async (name: string) =>
      (
        await send("POST", "/basemaps", {
          name,
          type: "raster_tiles",
          url: `https://tiles.example/${name}/{z}/{x}/{y}.png`,
        })
      ).basemap.id;
    await basemap("first");
    const gone = await basemap("gone");
    const { map } = await send("POST", "/maps", { title: "City", layerIds: [] });
    await sql("update karta.maps set basemap_id = $1 where id = $2", [gone, map.id]);
    const client = await db.$client.connect();
    try {
      // As saving the map does: the map, then a key-share lock on its basemap.
      await client.query("begin");
      await client.query("select 1 from karta.maps where id = $1 for update", [map.id]);
      runs = 0;
      const deleting = send("DELETE", `/basemaps/${gone}`);
      // It holds the basemap and waits for the map: first, so it is the one that is ended.
      await new Promise((r) => setTimeout(r, 300));
      await client.query("select 1 from karta.basemaps where id = $1 for key share", [gone]);
      await client.query("commit");
      await deleting;
      expect(runs).toBe(2);
    } finally {
      client.release();
    }
    expect(await sql("select basemap_id from karta.maps")).toEqual([{ basemap_id: null }]);
  });
});
