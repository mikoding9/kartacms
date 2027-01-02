import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { findCoordinateSystems } from "./crs.js";

describe.skipIf(!adminUrl)("findCoordinateSystems (integration, D-281)", () => {
  let testDb: TestDatabase;
  let db: Db;
  const find = (q: string, limit = 50) => findCoordinateSystems(db, q, limit);
  const srids = async (q: string) => (await find(q)).map((s) => s.srid);

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await testDb.query("superuser", "create extension if not exists postgis");
    db = createDb(testDb.urlFor("karta_app"), "5s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("offers the usual two before anything is typed", async () => {
    expect(await find("")).toEqual([
      { srid: 4326, code: "EPSG:4326", name: "WGS 84" },
      { srid: 3857, code: "EPSG:3857", name: "WGS 84 / Pseudo-Mercator" },
    ]);
  });

  it("finds a system by its number first", async () => {
    const utm = { srid: 32748, code: "EPSG:32748", name: "WGS 84 / UTM zone 48S" };
    for (const q of ["32748", "epsg:32748", "EPSG: 32748", "utm 32748"]) {
      expect((await find(q))[0], q).toEqual(utm);
    }
    // 4326 is in the code of others too.
    expect((await srids("4326"))[0]).toBe(4326);
  });

  it("finds every word in any order, whatever the case", async () => {
    for (const q of ["utm 48s", "48S UTM", "wgs84 utm 48s", "WGS 84 / UTM zone 48S"]) {
      expect(await srids(q), q).toContain(32748);
    }
    const names = (await find("utm 48s")).map((s) => s.name);
    expect(names[0]).toBe("WGS 84 / UTM zone 48S");
    expect(names.every((n) => /utm.*48s/i.test(n))).toBe(true);
    expect((await srids("lambert 93"))[0]).toBe(2154);
    expect((await srids("lambert93"))[0]).toBe(2154);
    expect((await srids("wgs84"))[0]).toBe(4326);
    expect(await find("no such system")).toEqual([]);
  });

  it("puts EPSG first, then what isn't deprecated, then short names", async () => {
    const found = await find("lambert 93");
    const rank = (s: { code: string; name: string }) =>
      (s.code.startsWith("EPSG:") ? 0 : 2000) +
      (s.name.includes("(deprecated)") ? 1000 : 0) +
      s.name.length;
    expect(found.some((s) => !s.code.startsWith("EPSG:"))).toBe(true);
    expect(found.map(rank)).toEqual(found.map(rank).sort((a, b) => a - b));
    expect(await find("utm", 3)).toHaveLength(3);
  });

  it("takes % and _ as they are", async () => {
    expect(await find("%")).toEqual([]);
    expect((await find("_")).every((s) => s.name.includes("_"))).toBe(true);
    expect(await find("\\")).toEqual([]);
  });

  it("leaves out what can't be a file's: geocentric, or without a definition", async () => {
    // 4978 is WGS 84 geocentric, 8857 has no text; 4979 is a 3D one of longitude and latitude.
    expect(await srids("4978")).toEqual([]);
    expect(await srids("8857")).toEqual([]);
    expect(await srids("4979")).toEqual([4979]);
  });

  it("names a bound system after its source", async () => {
    expect((await find("3823"))[0]).toEqual({ srid: 3823, code: "EPSG:3823", name: "TWD97" });
  });
});
