/**
 * "Try it with sample data" (D-219), over PostgreSQL and the whole API: who may load it,
 * that it is made once, and above all that removing it takes nothing a person made or
 * another map uses, says why when it can't, and goes on after a failure.
 */
import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { givePermission, TEST_APP_URL } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import {
  addFile,
  addLayer,
  addMap,
  addToMap,
  type Bench,
  dropTables,
  openBench,
} from "../testing/person-worlds.js";
import { adminUrl } from "../testing/pg.js";
import { type LoadedSample, loadSample } from "../testing/sample.js";
import { SAMPLE_FILE_PATH } from "./content.js";

describe.skipIf(!adminUrl)("the sample data (integration, D-219)", () => {
  let bench: Bench;
  let n = 0;
  const sql = (text: string, params?: unknown[]) => bench.sql(text, params);
  const exists = async (table: string, id: string) =>
    (await sql(`select 1 from karta.${table} where id = $1`, [id])).length === 1;

  async function call(user: CurrentUser, method: string, path: string, body?: unknown) {
    const res = await bench.api.app.request(`/api${path}`, {
      method,
      headers: {
        "x-test-user": user.id,
        origin: TEST_APP_URL,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  }
  const look = async (user: CurrentUser) =>
    (await call(user, "GET", "/sample/removal")).json.removal;
  const get = async (user: CurrentUser) => (await call(user, "GET", "/sample")).json.sample;

  /** A publisher in a team of their own. */
  async function publisher(): Promise<{ user: CurrentUser; team: TestTeam }> {
    const team = await addTeam(bench.testDb, `Team ${++n}`);
    return { user: await addPerson(bench.testDb, `Pub${n}`, "publisher", [team]), team };
  }

  interface World extends LoadedSample {
    user: CurrentUser;
    team: TestTeam;
    map: string;
    key: string;
  }
  /** Someone with the finished sample data. */
  async function world(): Promise<World> {
    const { user, team } = await publisher();
    const started = await call(user, "POST", "/sample", { teamId: team.id });
    expect(started.status).toBe(201);
    const loaded = await loadSample(bench.testDb, user.id);
    await bench.api.sample.finish();
    const { map } = await get(user);
    const [{ storage_key: key }] = await sql(
      "select storage_key from karta.uploads where id = $1",
      [loaded.uploadId],
    );
    return { ...loaded, user, team, map: map.id, key };
  }

  async function expectWhole(w: World) {
    expect(await exists("maps", w.map)).toBe(true);
    expect(await exists("layers", w.cities)).toBe(true);
    expect(await exists("layers", w.earthquakes)).toBe(true);
    expect(await exists("uploads", w.uploadId)).toBe(true);
    expect(bench.api.storage.objects.has(w.key)).toBe(true);
  }
  async function expectGone(w: World) {
    expect(await exists("maps", w.map)).toBe(false);
    expect(await exists("layers", w.cities)).toBe(false);
    expect(await exists("layers", w.earthquakes)).toBe(false);
    expect(await exists("uploads", w.uploadId)).toBe(false);
    expect(bench.api.storage.objects.has(w.key)).toBe(false);
    expect(await get(w.user)).toBeNull();
  }

  beforeAll(async () => {
    bench = await openBench();
  });
  afterEach(() => {
    bench.statements.reset();
    bench.api.queue.failWith = undefined;
    bench.api.storage.beforeDelete = undefined;
  });
  afterAll(() => bench?.close());

  describe("loading it", () => {
    it("is an ordinary upload and load of the person's, with the file that comes along", async () => {
      const { user, team } = await publisher();
      expect(await get(user)).toBeNull();
      const { status, json } = await call(user, "POST", "/sample", { teamId: team.id });
      expect(status).toBe(201);
      expect(json.sample).toEqual({
        state: "loading",
        error: null,
        progress: 0,
        map: null,
        layers: [],
        kept: false,
      });
      const [upload] = await sql("select * from karta.uploads where uploaded_by = $1", [user.id]);
      expect(upload).toMatchObject({ team_id: team.id, counts_for: user.id, status: "uploaded" });
      const file = await readFile(SAMPLE_FILE_PATH);
      expect(Buffer.from(bench.api.storage.bodies.get(upload.storage_key) ?? [])).toEqual(file);
      expect(bench.api.queue.added.at(-1)).toMatchObject({
        task: "vector_ingest",
        input: { upload_id: upload.id, team_id: team.id },
      });
    });

    it("is for admins and for publishers in a team", async () => {
      const { team } = await publisher();
      const code = async (user: CurrentUser, teamId?: string) => {
        const { status, json } = await call(user, "POST", "/sample", { teamId });
        return `${status} ${json.error}`;
      };
      const editor = await addPerson(bench.testDb, "Edi", "editor", [team]);
      expect(await code(editor, team.id)).toMatch(/^403/);
      const alone = await addPerson(bench.testDb, "Alone", "publisher");
      expect(await code(alone)).toBe("422 team_required");
      expect(await code(alone, team.id)).toBe("403 not_in_team");
      expect(await sql("select 1 from karta.uploads where uploaded_by = $1", [alone.id])).toEqual(
        [],
      );
      const admin = await addPerson(bench.testDb, "Boss", "admin");
      expect((await call(admin, "POST", "/sample", {})).status).toBe(201);
    });

    it("happens once for two clicks at the same moment", async () => {
      const { user, team } = await publisher();
      const answers = await Promise.all(
        [1, 2, 3].map(() => call(user, "POST", "/sample", { teamId: team.id })),
      );
      expect(answers.map((a) => a.status).sort()).toEqual([201, 409, 409]);
      expect(answers.find((a) => a.status === 409)?.json.error).toBe("sample_exists");
      expect(
        await sql("select 1 from karta.uploads where uploaded_by = $1", [user.id]),
      ).toHaveLength(1);
      expect((await call(user, "POST", "/sample", { teamId: team.id })).status).toBe(409);
    });

    it("can be done again after it failed, and leaves nothing of the first time", async () => {
      const { user, team } = await publisher();
      await call(user, "POST", "/sample", { teamId: team.id });
      await sql(
        `with u as (update karta.uploads set status = 'failed', error = 'Broken.'
           where uploaded_by = $1 returning id)
         update karta.jobs set status = 'failed', error = 'Broken.' where upload_id in (select id from u)`,
        [user.id],
      );
      const first = await call(user, "GET", "/sample");
      expect(first.json.sample).toMatchObject({ state: "failed", error: "Broken." });
      const [old] = await sql("select id from karta.uploads where uploaded_by = $1", [user.id]);
      const second = await call(user, "POST", "/sample", { teamId: team.id });
      expect(second.status).toBe(201);
      expect(second.json.sample.state).toBe("loading");
      expect(await exists("uploads", old.id)).toBe(false);
    });

    it("gives up a file whose process died while it stored it", async () => {
      const { user, team } = await publisher();
      const { id } = await addFile(bench, { team: team.id, by: user.id, status: "pending" });
      await sql("update karta.uploads set sample = 'loading' where id = $1", [id]);
      expect((await call(user, "POST", "/sample", { teamId: team.id })).status).toBe(409);
      expect((await call(user, "DELETE", "/sample")).json.error).toBe("sample_starting");
      await sql(
        "update karta.uploads set updated_at = now() - interval '5 minutes' where id = $1",
        [id],
      );
      expect((await call(user, "POST", "/sample", { teamId: team.id })).status).toBe(201);
    });
  });

  describe("its map", () => {
    it("is private, whole, and one that the editor could save as it is", async () => {
      const w = await world();
      const { map } = (await call(w.user, "GET", `/maps/${w.map}`)).json;
      expect(map).toMatchObject({ visibility: "private", revision: 1 });
      expect(map.layers.map((l: { layerId: string }) => l.layerId)).toEqual([
        w.earthquakes,
        w.cities,
      ]);
      expect(JSON.stringify(map.design)).toContain(w.earthquakes);
      expect(JSON.stringify(map.design)).not.toContain("table:");
      // The save checks the design, the styles and the interactions.
      const saved = await call(w.user, "PUT", `/maps/${w.map}`, {
        revision: map.revision,
        slug: map.slug,
        title: map.title,
        description: map.description,
        basemapId: map.basemapId,
        noBasemap: map.noBasemap,
        view: map.view,
        design: map.design,
        layers: map.layers.map(
          ({
            layerId,
            styleId,
            visible,
            opacity,
            interaction,
            style,
          }: Record<string, unknown>) => ({
            layerId,
            styleId,
            visible,
            opacity,
            interaction,
            style,
          }),
        ),
      });
      expect(saved).toMatchObject({ status: 200 });
      const [layer] = await sql("select * from karta.layers where id = $1", [w.cities]);
      expect(layer).toMatchObject({ licence: "Public domain", search_attributes: ["name"] });
      expect((await get(w.user)).state).toBe("ready");
    });

    it("is made once, also by two replicas, and not again when it was deleted", async () => {
      const { user, team } = await publisher();
      await call(user, "POST", "/sample", { teamId: team.id });
      expect(await bench.api.sample.finish()).toBe(0);
      await loadSample(bench.testDb, user.id);
      const made = await Promise.all([1, 2, 3].map(() => bench.api.sample.finish()));
      expect(made.sort()).toEqual([0, 0, 1]);
      const { map } = await get(user);
      expect((await call(user, "DELETE", `/maps/${map.id}`)).status).toBeLessThan(300);
      expect(await bench.api.sample.finish()).toBe(0);
      expect(await get(user)).toMatchObject({ state: "ready", map: null });
    });

    it("is tried again after a failure", async () => {
      const { user, team } = await publisher();
      await call(user, "POST", "/sample", { teamId: team.id });
      await loadSample(bench.testDb, user.id);
      bench.statements.before = (text) => {
        if (/insert into "karta"."map_layers"/.test(text)) throw new Error("gone away");
      };
      await expect(bench.api.sample.finish()).rejects.toThrow();
      bench.statements.reset();
      expect(await get(user)).toMatchObject({ state: "loading", map: null });
      expect(await bench.api.sample.finish()).toBe(1);
    });

    it("is not made for someone who is gone, or without one of its layers", async () => {
      const [a, b] = [await publisher(), await publisher()];
      for (const { user, team } of [a, b]) {
        await call(user, "POST", "/sample", { teamId: team.id });
      }
      await loadSample(bench.testDb, a.user.id);
      const { cities } = await loadSample(bench.testDb, b.user.id);
      await sql("delete from karta.users where id = $1", [a.user.id]);
      expect((await call(b.user, "DELETE", `/layers/${cities}`)).status).toBeLessThan(300);
      expect(await bench.api.sample.finish()).toBe(0);
      expect(await bench.api.sample.finish()).toBe(0);
      expect(await get(b.user)).toMatchObject({ state: "ready", map: null });
      expect((await call(b.user, "DELETE", "/sample")).json.sample).toBeNull();
    });
  });

  describe("removing it", () => {
    it("takes the map, the layers with their tables, and the file, and nothing else", async () => {
      const w = await world();
      const other = await world();
      const file = await addFile(bench, { team: w.team.id, by: w.user.id });
      const layer = await addLayer(bench, { file, managers: [w.team.id] });
      const map = await addMap(bench, w.user.id, [layer.id]);
      expect(await look(w.user)).toMatchObject({
        map: { id: w.map, public: false, shared: false },
        layers: [{ stays: false }, { stays: false }],
        changed: false,
        unsaved: false,
        refused: null,
      });
      await expectWhole(w);
      const { status, json } = await call(w.user, "DELETE", "/sample");
      expect(status).toBe(200);
      expect(json).toEqual({ removed: { map: true, layers: 2, file: true }, sample: null });
      await expectGone(w);
      await dropTables(bench);
      await expectWhole(other);
      expect(await exists("uploads", file.id)).toBe(true);
      expect(await exists("layers", layer.id)).toBe(true);
      expect(await exists("maps", map)).toBe(true);
      expect((await call(w.user, "DELETE", "/sample")).json.error).toBe("sample_not_found");
      // It can be loaded again.
      expect((await call(w.user, "POST", "/sample", { teamId: w.team.id })).status).toBe(201);
    });

    it.each(["own", "someone else's"])(
      "keeps a layer that %s map uses, and the file, and can be done again later",
      async (whose) => {
        const w = await world();
        const owner = whose === "own" ? w.user.id : (await publisher()).user.id;
        const map = await addMap(bench, owner, [w.cities]);
        const seen = await look(w.user);
        expect(seen.refused).toBeNull();
        expect(seen.layers).toMatchObject([
          {
            id: w.cities,
            stays: true,
            usedBy: whose === "own" ? [{ id: map }] : [],
            usedByOthers: whose === "own" ? 0 : 1,
          },
          { id: w.earthquakes, stays: false },
        ]);
        const { json } = await call(w.user, "DELETE", "/sample");
        expect(json.removed).toEqual({ map: true, layers: 1, file: false });
        expect(json.sample).toMatchObject({ state: "removing", map: null, kept: true });
        expect(json.sample.layers).toEqual([{ id: w.cities, title: "Cities" }]);
        expect(await exists("layers", w.cities)).toBe(true);
        expect(await exists("uploads", w.uploadId)).toBe(true);
        expect(await exists("maps", w.map)).toBe(false);
        expect(await exists("layers", w.earthquakes)).toBe(false);
        // The round doesn't bring the map back.
        await bench.api.sample.finish();
        expect((await get(w.user)).map).toBeNull();

        await sql("delete from karta.maps where id = $1", [map]);
        expect((await get(w.user)).kept).toBe(false);
        expect((await call(w.user, "DELETE", "/sample")).json.sample).toBeNull();
        await expectGone(w);
      },
    );

    it("keeps it for an admin too, who may delete such a layer elsewhere", async () => {
      const user = await addPerson(bench.testDb, `Admin${++n}`, "admin");
      await call(user, "POST", "/sample", {});
      const { cities } = await loadSample(bench.testDb, user.id);
      await bench.api.sample.finish();
      await addMap(bench, (await publisher()).user.id, [cities]);
      const { json } = await call(user, "DELETE", "/sample");
      expect(json.removed).toEqual({ map: true, layers: 1, file: false });
      expect(await exists("layers", cities)).toBe(true);
    });

    it("keeps a layer that a map starts to use while it is being removed", async () => {
      const w = await world();
      const map = await addMap(bench, w.user.id, []);
      let added = false;
      bench.statements.after = async (text) => {
        // The map is gone, the layers are next: after every look.
        if (added || !/delete from "karta"."maps"/.test(text)) return;
        added = true;
        await addToMap(bench, map, w.cities);
      };
      const { json } = await call(w.user, "DELETE", "/sample");
      expect(added).toBe(true);
      expect(json.removed).toEqual({ map: true, layers: 1, file: false });
      expect(await exists("layers", w.cities)).toBe(true);
    });

    it("keeps a copy of the map, and what it needs", async () => {
      const w = await world();
      const copy = await call(w.user, "POST", `/maps/${w.map}/duplicate`, {});
      expect(copy.status).toBe(201);
      const { json } = await call(w.user, "DELETE", "/sample");
      expect(json.removed).toEqual({ map: true, layers: 0, file: false });
      const { map } = (await call(w.user, "GET", `/maps/${copy.json.map.id}`)).json;
      expect(map.layers).toHaveLength(2);
    });

    it("leaves a layer that has other data by now, which is the person's own", async () => {
      const w = await world();
      const file = await addFile(bench, { team: w.team.id, by: w.user.id });
      await sql("update karta.layers set upload_id = $2 where id = $1", [w.cities, file.id]);
      expect((await call(w.user, "DELETE", "/sample")).json.sample).toBeNull();
      expect(await exists("layers", w.cities)).toBe(true);
      expect(await exists("uploads", file.id)).toBe(true);
      expect(await exists("uploads", w.uploadId)).toBe(false);
    });

    it("leaves a layer whose data is replaced just before it is its turn", async () => {
      const w = await world();
      const file = await addFile(bench, { team: w.team.id, by: w.user.id });
      let replaced = false;
      bench.statements.after = async (text) => {
        // The first deletion of a layer: Cities, by title. Earthquakes was listed with it.
        if (replaced || !/delete from "karta"."layers"/.test(text)) return;
        replaced = true;
        await sql("update karta.layers set upload_id = $2 where id = $1", [w.earthquakes, file.id]);
      };
      await call(w.user, "DELETE", "/sample");
      expect(replaced).toBe(true);
      expect(await exists("layers", w.earthquakes)).toBe(true);
      expect(await exists("layers", w.cities)).toBe(false);
    });

    it("leaves a map that is someone else's by now", async () => {
      const w = await world();
      const { user } = await publisher();
      // An admin, whom the map's own rules wouldn't stop.
      await sql("update karta.users set role = 'admin' where id = $1", [w.user.id]);
      await sql("update karta.maps set owner_id = $2 where id = $1", [w.map, user.id]);
      const { json } = await call(w.user, "DELETE", "/sample");
      expect(json.removed).toEqual({ map: false, layers: 0, file: false });
      expect(await exists("maps", w.map)).toBe(true);
    });

    it("says what the person changed, and still works after versions of the map (D-217)", async () => {
      const w = await world();
      await sql(
        "insert into karta.map_drafts (map_id, user_id, base_revision, doc) values ($1, $2, 1, '{}')",
        [w.map, w.user.id],
      );
      expect((await look(w.user)).unsaved).toBe(true);
      expect((await look(w.user)).changed).toBe(false);
      for (const title of ["Mine", "Mine too"]) {
        expect((await call(w.user, "PATCH", `/maps/${w.map}`, { title })).status).toBe(200);
      }
      expect((await look(w.user)).changed).toBe(true);
      const { versions } = (await call(w.user, "GET", `/maps/${w.map}/versions`)).json;
      expect(versions.length).toBeGreaterThan(1);
      expect((await call(w.user, "DELETE", "/sample")).status).toBe(200);
      await expectGone(w);
    });

    it("says so when a layer's style or rows were changed", async () => {
      const [styled, edited] = [await world(), await world()];
      const { styles } = (await call(styled.user, "GET", `/layers/${styled.cities}/styles`)).json;
      const path = `/layers/${styled.cities}/styles/${styles[0].id}`;
      expect((await call(styled.user, "PATCH", path, { name: "Mine" })).status).toBe(200);
      expect((await look(styled.user)).changed).toBe(true);
      const item = await call(edited.user, "POST", `/layers/${edited.cities}/items`, {
        properties: { name: "Home" },
        geometry: { type: "Point", coordinates: [10, 50] },
      });
      expect(item.status).toBe(201);
      expect((await look(edited.user)).changed).toBe(true);
      expect((await call(edited.user, "DELETE", "/sample")).status).toBe(200);
      await expectGone(edited);
    });

    it("says when the map is public or shared", async () => {
      const w = await world();
      await sql("update karta.maps set visibility = 'public' where id = $1", [w.map]);
      await sql(
        "insert into karta.map_teams (map_id, team_id, created_by, grants) values ($1, $2, $3, false)",
        [w.map, w.team.id, w.user.id],
      );
      expect((await look(w.user)).map).toMatchObject({ public: true, shared: true });
      expect((await call(w.user, "DELETE", "/sample")).status).toBe(200);
      await expectGone(w);
    });

    it.each([
      [
        "an admin's key for the map",
        "admin_required",
        (w: World) =>
          sql(
            `insert into karta.api_keys (name, kind, key_hash, prefix, map_id, user_id)
             values ('k', 'map', $2, 'karta_x', $1, $3)`,
            [w.map, w.map, bench.admin.id],
          ),
      ],
      [
        "an admin's share of the map",
        "admin_required",
        (w: World) =>
          sql(
            "insert into karta.map_teams (map_id, team_id, created_by, grants) values ($1, $2, $3, true)",
            [w.map, w.team.id, bench.admin.id],
          ),
      ],
      [
        "a row rule on a layer",
        "row_rule_admin_only",
        async (w: World) => {
          const team = await addTeam(bench.testDb, `Ruled ${++n}`);
          // The last layer to go: the look must come before anything went.
          await givePermission(bench.testDb, team.id, w.earthquakes, ["read"], {
            field: "depth",
            op: "eq",
            value: "Deep",
          });
        },
      ],
    ] as const)("is refused whole by %s, with the reason", async (_, code, hold) => {
      const w = await world();
      await hold(w);
      const { refused } = await look(w.user);
      expect(refused.code).toBe(code);
      const { status, json } = await call(w.user, "DELETE", "/sample");
      expect(status).toBe(403);
      expect(json).toMatchObject({ error: code, message: refused.message });
      await expectWhole(w);
      expect((await get(w.user)).state).toBe("ready");
    });

    it("stops a load under way, and nothing is made of it later", async () => {
      const { user, team } = await publisher();
      await call(user, "POST", "/sample", { teamId: team.id });
      const { json } = await call(user, "DELETE", "/sample");
      expect(json).toEqual({ removed: { map: false, layers: 0, file: true }, sample: null });
      const [job] = await sql("select status from karta.jobs where created_by = $1", [user.id]);
      expect(job.status).toBe("cancelled");
      expect(bench.api.queue.cancelled.length).toBeGreaterThan(0);
      expect(await bench.api.sample.finish()).toBe(0);
      expect(await sql("select 1 from karta.maps where owner_id = $1", [user.id])).toEqual([]);
    });

    it("makes no map for a load that ended while the removal had begun", async () => {
      const { user, team } = await publisher();
      await call(user, "POST", "/sample", { teamId: team.id });
      const { cities } = await loadSample(bench.testDb, user.id);
      const map = await addMap(bench, user.id, [cities]);
      // Loaded and not finished yet: the removal comes first, and leaves a layer.
      expect((await call(user, "DELETE", "/sample")).json.sample.state).toBe("removing");
      expect(await bench.api.sample.finish()).toBe(0);
      const own = await sql("select id from karta.maps where owner_id = $1", [user.id]);
      expect(own).toEqual([{ id: map }]);
    });

    it.each(["the map", "a layer", "the file"])(
      "goes on where it stopped when %s could not be deleted",
      async (what) => {
        const w = await world();
        if (what === "the file") {
          bench.api.storage.beforeDelete = () => {
            throw new Error("storage is away");
          };
        } else {
          const table = what === "the map" ? "maps" : "layers";
          bench.statements.before = (text) => {
            if (text.startsWith(`delete from "karta"."${table}"`)) throw new Error("gone away");
          };
        }
        const first = await call(w.user, "DELETE", "/sample");
        expect(first.status).toBe(503);
        expect(first.json.error).toBe("sample_removal_stopped");
        expect((await get(w.user)).state).toBe("removing");
        bench.statements.reset();
        bench.api.storage.beforeDelete = undefined;
        expect((await call(w.user, "DELETE", "/sample")).json.sample).toBeNull();
        await expectGone(w);
      },
    );

    it("is recorded with what went", async () => {
      const w = await world();
      await call(w.user, "DELETE", "/sample");
      const events = await sql(
        `select action, details from karta.audit_events
         where actor_id = $1 and entity_type = 'sample' order by at`,
        [w.user.id],
      );
      expect(events.map((e) => e.action)).toEqual(["create", "finish", "delete"]);
      expect(events[2].details).toMatchObject({ map: w.map, file: true });
      expect(events[2].details.layers).toHaveLength(2);
    });

    it("does none of the first steps for its person, neither before nor after", async () => {
      const w = await world();
      const steps = async () => (await call(w.user, "GET", "/stats")).json.firstSteps;
      const none = { data: false, style: false, map: false, share: false };
      expect(await steps()).toEqual(none);
      const { styles } = (await call(w.user, "GET", `/layers/${w.cities}/styles`)).json;
      const path = `/layers/${w.cities}/styles/${styles[0].id}`;
      expect((await call(w.user, "PATCH", path, { name: "Mine" })).status).toBe(200);
      const open = { visibility: "public" };
      await sql("update karta.teams set can_make_public = true where id = $1", [w.team.id]);
      expect((await call(w.user, "POST", `/maps/${w.map}/visibility`, open)).status).toBe(200);
      expect(await steps()).toEqual(none);
      const copy = await call(w.user, "POST", `/maps/${w.map}/duplicate`, {});
      expect(await steps()).toEqual({ ...none, map: true });
      await call(w.user, "DELETE", `/maps/${copy.json.map.id}`);
      await call(w.user, "DELETE", "/sample");
      await expectGone(w);
      expect(await steps()).toEqual(none);
    });

    it("never touches what the team has when someone else asks", async () => {
      const w = await world();
      const mate = await addPerson(bench.testDb, `Mate${++n}`, "publisher", [w.team]);
      expect(await get(mate)).toBeNull();
      expect((await call(mate, "DELETE", "/sample")).status).toBe(404);

      await expectWhole(w);
    });
  });
});
