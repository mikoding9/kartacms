/**
 * A row rule and the public maps that show its layer whole to everyone (D-225),
 * over PostgreSQL and the whole API: they stay public unless the request that
 * stores the rule asks to make them private, and then both happen or neither.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { TEST_APP_URL } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { addLayer, addMap, type Bench, call, openBench } from "../testing/person-worlds.js";
import { adminUrl } from "../testing/pg.js";
import { layerAccess } from "../tiles/access.js";

const WEST = { attr: "region", op: "eq", value: "West" };

describe.skipIf(!adminUrl)("a row rule and public maps (integration, D-225)", () => {
  let bench: Bench;
  let team: TestTeam;
  let pat: CurrentUser;

  beforeAll(async () => {
    bench = await openBench();
    team = await addTeam(bench.testDb, "Town");
    pat = await addPerson(bench.testDb, "Pat", "publisher", [team]);
  });
  afterEach(async () => {
    bench.statements.reset();
    await bench.sql("delete from karta.maps");
    await bench.sql("delete from karta.permissions");
  });
  afterAll(() => bench?.close());

  /** A map with these layers that an admin made public, so it opens them all. */
  async function publicMap(owner: CurrentUser, layers: string[]): Promise<string> {
    const id = await addMap(bench, owner.id, layers);
    const made = await call(bench, "POST", `/maps/${id}/visibility`, { visibility: "public" });
    expect(made.status).toBe(200);
    return id;
  }
  const stored = async (id: string) =>
    (
      await bench.sql(
        `select visibility, listed, taken_down, cardinality(opened_layer_ids) as opened
         from karta.maps where id = $1`,
        [id],
      )
    )[0];
  const PUBLIC = { visibility: "public", listed: true, taken_down: false, opened: 1 };
  const rule = async (layer: string) =>
    (
      await bench.sql(
        "select row_filter from karta.permissions where layer_id = $1 and action = 'read'",
        [layer],
      )
    )[0]?.row_filter;
  const entries = (id: string) =>
    bench.sql("select * from karta.audit_events where entity_type = 'map' and entity_id = $1", [
      id,
    ]);
  const put = (layer: string, body: unknown) =>
    call(bench, "PUT", `/layers/${layer}/permissions/${team.id}`, body);
  /** What a visitor reads of the layer through the map. */
  async function visitorReads(layer: string, map: string): Promise<boolean> {
    const catalog = await loadCatalog(bench.db);
    const found = catalog.layersById.get(layer);
    if (!found) throw new Error("no layer");
    return layerAccess({ kind: "anonymous" }, found, catalog.mapsById.get(map), catalog).read;
  }

  it.each([
    ["nothing", {}],
    ["keep", { publicMaps: "keep" }],
  ])("stores the rule and leaves the maps public when the request says %s", async (_, more) => {
    const layer = await addLayer(bench);
    const map = await publicMap(bench.admin, [layer.id]);
    const before = await entries(map);
    const { json: maps } = await call(bench, "GET", `/layers/${layer.id}/maps`);
    expectDocumented("listLayerMaps", 200, maps);
    expect(maps).toMatchObject({ maps: [{ id: map, opensLayer: true }], otherOpening: 0 });

    const { status, json } = await put(layer.id, { rowFilter: WEST, ...more });
    expect(status).toBe(200);
    expectDocumented("putLayerPermission", 200, json);
    expect(json.permission.rowFilter).toEqual(WEST);
    expect(json.publicMaps).toMatchObject([{ id: map }]);
    expect(json.madePrivate).toEqual([]);
    expect(await stored(map)).toEqual(PUBLIC);
    expect(await visitorReads(layer.id, map)).toBe(true);
    expect(await entries(map)).toHaveLength(before.length);
  });

  it("makes them private with the rule when asked, and only those that show every row", async () => {
    const [layer, other] = [await addLayer(bench), await addLayer(bench)];
    const own = await publicMap(bench.admin, [layer.id, other.id]);
    const pats = await publicMap(pat, [layer.id]);
    const elsewhere = await publicMap(bench.admin, [other.id]);
    const closed = await publicMap(pat, [layer.id]);
    // Public, but it doesn't open the layer: nobody reads it there (D-170).
    await bench.sql("update karta.maps set opened_layer_ids = '{}' where id = $1", [closed]);
    const privateMap = await addMap(bench, pat.id, [layer.id]);
    const untouched = await Promise.all([elsewhere, closed, privateMap].map(stored));

    const { status, json } = await put(layer.id, { rowFilter: WEST, publicMaps: "makePrivate" });
    expect(status).toBe(200);
    expectDocumented("putLayerPermission", 200, json);
    expect(json.publicMaps).toEqual([]);
    expect(json.madePrivate.map((m: { id: string }) => m.id).sort()).toEqual([own, pats].sort());
    expect(await rule(layer.id)).toEqual(WEST);
    expect(await stored(own)).toEqual({
      visibility: "private",
      listed: false,
      taken_down: false,
      opened: 0,
    });
    // Someone else's stays closed until an admin opens it again (D-208).
    expect(await stored(pats)).toEqual({
      visibility: "private",
      listed: false,
      taken_down: true,
      opened: 0,
    });
    expect(await Promise.all([elsewhere, closed, privateMap].map(stored))).toEqual(untouched);
    expect(await visitorReads(layer.id, own)).toBe(false);
    expect(await visitorReads(layer.id, pats)).toBe(false);
    expect(await visitorReads(other.id, elsewhere)).toBe(true);

    for (const map of [own, pats]) {
      const made = (await entries(map)).filter((e) => e.method === "PUT");
      expect(made).toMatchObject([
        {
          actor_id: bench.admin.id,
          actor_label: bench.admin.email,
          action: "set_visibility",
          route: "/api/layers/:id/permissions/:teamId",
          details: { visibility: "private", withRowRule: { layerId: layer.id, teamId: team.id } },
        },
      ]);
    }
    expect((await entries(elsewhere)).filter((e) => e.method === "PUT")).toEqual([]);
    const { json: maps } = await call(bench, "GET", `/layers/${layer.id}/maps`);
    expect(maps.maps.filter((m: { opensLayer: boolean }) => m.opensLayer)).toEqual([]);
  });

  it("stores neither the rule nor the change to a map when one of them fails", async () => {
    const layer = await addLayer(bench);
    const map = await publicMap(bench.admin, [layer.id]);
    const refused = await put(layer.id, {
      rowFilter: { attr: "nowhere", op: "eq", value: 1 },
      publicMaps: "makePrivate",
    });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toBe("invalid_row_rule");
    expect(await stored(map)).toEqual(PUBLIC);

    // The audit entry fails, after the map was made private.
    let madePrivate = false;
    bench.statements.before = (text) => {
      if (/update "karta"."maps"/.test(text)) madePrivate = true;
      else if (madePrivate && /insert into "karta"."audit_events"/.test(text)) {
        throw new Error("no more");
      }
    };
    expect((await put(layer.id, { rowFilter: WEST, publicMaps: "makePrivate" })).status).toBe(500);
    bench.statements.reset();
    expect(madePrivate).toBe(true);
    expect(await rule(layer.id)).toBeUndefined();
    expect(await stored(map)).toEqual(PUBLIC);
    expect(await visitorReads(layer.id, map)).toBe(true);
  });

  it("changes no map without a rule, and takes no other word", async () => {
    const layer = await addLayer(bench);
    const map = await publicMap(bench.admin, [layer.id]);
    const whole = await put(layer.id, { rowFilter: null, publicMaps: "makePrivate" });
    expect(whole.status).toBe(200);
    expect(whole.json).toMatchObject({ publicMaps: [], madePrivate: [] });
    expect(await stored(map)).toEqual(PUBLIC);

    const wrong = await put(layer.id, { rowFilter: WEST, publicMaps: "delete" });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe("invalid_body");
    expect(await rule(layer.id)).toBeNull();
  });

  it("is for admins: a publisher who manages the layer changes neither", async () => {
    const layer = await addLayer(bench, { managers: [team.id] });
    const map = await publicMap(pat, [layer.id]);
    const other = await addTeam(bench.testDb, `T${randomUUID().slice(0, 8)}`);
    const res = await bench.api.app.request(`/api/layers/${layer.id}/permissions/${other.id}`, {
      method: "PUT",
      headers: {
        "x-test-user": pat.id,
        origin: TEST_APP_URL,
        "content-type": "application/json",
      },
      body: JSON.stringify({ rowFilter: WEST, publicMaps: "makePrivate" }),
    });
    expect(res.status).toBe(403);
    expect(await stored(map)).toEqual(PUBLIC);
  });
});
