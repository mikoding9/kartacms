/**
 * Deleting a person with the data that is theirs alone (D-197), over
 * PostgreSQL and the whole API: what goes and what stays, what changes between
 * the look and the deletion, what is under way, and stopping at every step.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { givePermission, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import {
  type AddedFile,
  type AddedLayer,
  addFile,
  addJob,
  addLayer,
  addMap,
  addPersonWithTeam,
  addRegistered,
  addToMap,
  afterCancel,
  type Bench,
  call,
  deleteWithData,
  dropTables,
  finishLoad,
  lookAt,
  MANAGE,
  openBench,
} from "../testing/person-worlds.js";
import { adminUrl } from "../testing/pg.js";

describe.skipIf(!adminUrl)("deleting a person with their data (integration, D-197)", () => {
  let bench: Bench;
  const sql = (text: string, params?: unknown[]) => bench.sql(text, params);
  const count = async (text: string, params?: unknown[]) =>
    (await sql(`select count(*)::int as n from ${text}`, params))[0].n as number;

  beforeAll(async () => {
    bench = await openBench();
  });
  afterEach(() => {
    bench.statements.reset();
    bench.api.queue.failWith = undefined;
    bench.api.storage.beforeDelete = undefined;
  });
  afterAll(() => bench?.close());

  /** Vi with everything a person can have, beside Bob and a team they share. */
  interface World {
    vi: CurrentUser;
    team: TestTeam;
    bob: CurrentUser;
    shared: TestTeam;
    /** Layers that go. */
    own: AddedLayer;
    registered: AddedLayer;
    /** Layers that stay. */
    both: AddedLayer;
    ofShared: AddedLayer;
    unmanaged: AddedLayer;
    files: { spare: AddedFile; failed: AddedFile; pending: AddedFile; parts: AddedFile };
    aborted: AddedFile;
    sharedFile: AddedFile;
    sharedPending: AddedFile;
    map: string;
    bobsMap: string;
    jobs: { load: string; build: string; export: string; create: string };
    otherJob: string;
    exportId: string;
  }

  async function newWorld(): Promise<World> {
    const { user: vi, team } = await addPersonWithTeam(bench, "Vi");
    const { user: bob } = await addPersonWithTeam(bench, "Bob");
    const shared = await addTeam(bench.testDb, `Shared ${vi.name}`);
    await sql("insert into karta.team_members (team_id, user_id) values ($1, $2), ($1, $3)", [
      shared.id,
      vi.id,
      bob.id,
    ]);
    const mine = { team: team.id, by: vi.id };
    const theirs = { team: shared.id, by: vi.id };
    const own = await addLayer(bench, { file: await addFile(bench, mine), managers: [team.id] });
    const registered = await addRegistered(bench, [team.id]);
    const both = await addLayer(bench, {
      file: await addFile(bench, mine),
      managers: [team.id, shared.id],
    });
    const ofShared = await addLayer(bench, {
      file: await addFile(bench, theirs),
      managers: [shared.id],
      readers: [team.id],
    });
    const unmanaged = await addLayer(bench, { file: await addFile(bench, mine) });

    const build = "00000000-0000-4000-8000-".concat(own.id.slice(-12));
    await sql(
      `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom)
       values ($1::uuid, $2::uuid, 'pmtiles', 'builds/' || $2::text || '/' || $1::text || '.pmtiles', 5, 0, 5)`,
      [build, own.id],
    );
    await sql(
      `update karta.layers set mode = 'published', current_build_id = $1, attachments_enabled = true
       where id = $2`,
      [build, own.id],
    );
    for (const layer of [own, ofShared]) {
      await sql(
        `insert into karta.attachments (layer_id, source_table, id_column, feature_id, filename,
           content_type, position, original_key, size, created_by)
         values ($1::uuid, $2, 'karta_fid', '1', 'a.jpg', 'image/jpeg', 0, 'attachments/' || $1::text, 7, $3)`,
        [layer.id, layer.table, vi.id],
      );
      await sql(
        `insert into karta.feature_edits (layer_id, feature_id, action, user_id)
         values ($1, '1', 'update', $2)`,
        [layer.id, vi.id],
      );
      await sql(
        `insert into karta.layer_schedules (layer_id, url, every, set_by)
         values ($1, 'https://data.example/a.geojson', 'day', $2)`,
        [layer.id, vi.id],
      );
    }
    const files = {
      spare: await addFile(bench, mine),
      failed: await addFile(bench, { ...mine, status: "failed" }),
      pending: await addFile(bench, { ...mine, status: "pending" }),
      parts: await addFile(bench, { ...mine, status: "pending", multipart: true }),
    };
    const loading = await addFile(bench, { ...mine, status: "processing" });
    Object.assign(files, { loading });
    const map = await addMap(bench, vi.id, [own.id, ofShared.id]);
    const bobsMap = await addMap(bench, bob.id, [ofShared.id, both.id]);
    await sql(
      `insert into karta.api_keys (name, kind, map_id, user_id, prefix, key_hash) values
         ('map', 'map', $1, $2, $3, $3), ('own', 'personal', null, $2, $4, $4),
         ('bobs map', 'map', $5, $2, $6, $6)`,
      [map, vi.id, `a${vi.id}`, `b${vi.id}`, bobsMap, `c${vi.id}`],
    );
    await sql(
      `insert into karta.sessions (user_id, token, expires_at) values ($1, $2, now() + interval '1 day')`,
      [vi.id, `t${vi.id}`],
    );
    await sql(
      `insert into karta.accounts (user_id, account_id, provider_id) values ($1, $2, 'github')`,
      [vi.id, vi.id],
    );
    const jobs = {
      load: await addJob(bench, {
        type: "vector_ingest",
        payload: { upload_id: loading.id, team_id: team.id },
        upload: loading.id,
        by: vi.id,
      }),
      build: await addJob(bench, {
        type: "vector_tile_build",
        payload: { layer_id: own.id },
        layer: own.id,
        by: vi.id,
      }),
      export: await addJob(bench, { type: "export", layer: ofShared.id, by: vi.id }),
      create: await addJob(bench, {
        type: "layer_create",
        payload: { title: "Empty", team_id: team.id },
        by: vi.id,
      }),
    };
    const otherJob = await addJob(bench, {
      type: "vector_tile_build",
      payload: { layer_id: ofShared.id },
      layer: ofShared.id,
      by: vi.id,
    });
    const [{ id: exportId }] = await sql(
      `insert into karta.exports (id, layer_id, job_id, requested_by, format, crs, layer_revision,
         storage_key, filename, expires_at)
       values (gen_random_uuid(), $1, $2::uuid, $3, 'geojson', 'EPSG:4326', 1, $2::text, 'a.geojson',
         now() + interval '1 day') returning id`,
      [ofShared.id, jobs.export, vi.id],
    );
    return {
      ...{ vi, team, bob, shared, own, registered, both, ofShared, unmanaged, files, map, bobsMap },
      aborted: await addFile(bench, { ...mine, status: "aborted" }),
      sharedFile: await addFile(bench, theirs),
      sharedPending: await addFile(bench, { ...theirs, status: "pending" }),
      ...{ jobs, otherJob, exportId },
    };
  }

  /** What must be true at any moment, also when the deletion stopped halfway. */
  async function expectOthersUntouched(w: World): Promise<void> {
    const layers = [w.both, w.ofShared, w.unmanaged];
    expect(
      await count("karta.layers where id = any($1) and upload_id is not null", [
        layers.map((l) => l.id),
      ]),
    ).toBe(3);
    const files = [...layers.map((l) => l.file as AddedFile), w.sharedFile, w.sharedPending];
    expect(await count("karta.uploads where id = any($1)", [files.map((f) => f.id)])).toBe(5);
    for (const file of files) expect(bench.api.storage.objects.has(file.key), file.key).toBe(true);
    for (const { table } of layers) expect(await count(`karta_data.${table}`)).toBe(2);
    expect(await count(`city.${w.registered.table}`)).toBe(1);
    const onShared = [w.ofShared.id];
    expect(await count("karta.feature_edits where layer_id = any($1)", [onShared])).toBe(1);
    expect(
      await count("karta.attachments where layer_id = any($1) and deleted_at is null", [onShared]),
    ).toBe(1);
    expect(await count("karta.layer_schedules where layer_id = any($1)", [onShared])).toBe(1);
    expect(await count("karta.map_layers where map_id = $1", [w.bobsMap])).toBe(2);
    expect(await count("karta.api_keys where map_id = $1", [w.bobsMap])).toBe(1);
    expect(
      await count("karta.permissions where team_id = $1 and action = 'manage'", [w.shared.id]),
    ).toBe(2);
    expect(await count("karta.jobs where id = $1 and status = 'running'", [w.otherJob])).toBe(1);
    expect(await count("karta.users where id = $1", [w.bob.id])).toBe(1);
  }

  /** Nothing of theirs is left, but for what a grace period holds. */
  async function expectGone(w: World): Promise<void> {
    const { vi, team } = w;
    expect(await count("karta.users where id = $1", [vi.id])).toBe(0);
    expect(await count("karta.teams where id = $1", [team.id])).toBe(0);
    expect(await count("karta.maps where id = $1 or owner_id = $2", [w.map, vi.id])).toBe(0);
    expect(await count("karta.layers where id = any($1)", [[w.own.id, w.registered.id]])).toBe(0);
    const files = [w.own.file as AddedFile, ...Object.values(w.files)];
    expect(
      await count("karta.uploads where id = any($1) and status <> 'aborted'", [
        files.map((f) => f.id),
      ]),
    ).toBe(0);
    for (const { key } of files) expect(bench.api.storage.objects.has(key), key).toBe(false);
    expect([...bench.api.storage.multipart.values()]).not.toContain(w.files.parts.key);
    // What is aborted belongs to nobody, for the clean-up.
    const left = [...files, w.aborted].map((f) => f.id);
    expect(
      await count(
        "karta.uploads where id = any($1) and (team_id is not null or uploaded_by is not null)",
        [left],
      ),
    ).toBe(0);
    expect(await count("karta.accounts where user_id = $1", [vi.id])).toBe(0);
    expect(await count("karta.sessions where user_id = $1", [vi.id])).toBe(0);
    expect(await count("karta.api_keys where prefix = any($1)", [[`a${vi.id}`, `b${vi.id}`]])).toBe(
      0,
    );
    expect(await count("karta.instance_settings where key like '%' || $1", [vi.id])).toBe(0);
    expect(await count("karta.exports where id = $1 and expires_at <= now()", [w.exportId])).toBe(
      1,
    );
    expect(
      await count("karta.jobs where id = any($1) and status = 'cancelled'", [
        Object.values(w.jobs),
      ]),
    ).toBe(4);
    // The build and the photo wait for the clean-up, which finds them without a layer.
    expect(
      await count(
        "karta.builds where storage_key like 'builds/' || $1 || '/%' and layer_id is null and superseded_at is not null",
        [w.own.id],
      ),
    ).toBe(1);
    expect(
      await count(
        "karta.attachments where original_key = 'attachments/' || $1 and layer_id is null",
        [w.own.id],
      ),
    ).toBe(1);
    await dropTables(bench);
    const [{ there }] = await sql("select to_regclass($1) is not null as there", [
      `karta_data.${w.own.table}`,
    ]);
    expect(there).toBe(false);
  }

  const statusOf = async (id: string) =>
    (await sql("select status::text from karta.users where id = $1", [id]))[0]?.status;

  it("says what goes and what stays, and changes nothing", async () => {
    const w = await newWorld();
    const data = await lookAt(bench, w.vi.id);
    expect(data).toMatchObject({
      started: false,
      team: { id: w.team.id, name: w.team.name, otherMembers: 0 },
      maps: [{ id: w.map }],
      fileBytes: 60,
      attachments: { count: 1, bytes: 7 },
      loading: 2,
      exports: 1,
      keys: 1,
      otherMaps: [],
    });
    const ids = (list: { id: string }[]) => list.map((x) => x.id).sort();
    expect(ids(data.layers)).toEqual([w.own.id, w.registered.id].sort());
    expect(ids(data.files)).toEqual(
      [w.own.file as AddedFile, ...Object.values(w.files)].map((f) => f.id).sort(),
    );
    expect(data.stays.map(({ id, reason, teams }) => ({ id, reason, teams }))).toEqual(
      expect.arrayContaining([
        { id: w.both.id, reason: "managed", teams: [w.shared.name] },
        { id: w.unmanaged.id, reason: "unmanaged", teams: [] },
      ]),
    );
    expect(data.stays).toHaveLength(2);
    expect(await lookAt(bench, w.vi.id)).toEqual(data);
    expect(await statusOf(w.vi.id)).toBe("active");
    await expectOthersUntouched(w);
  });

  it("deletes what is theirs alone, and nothing else", async () => {
    const w = await newWorld();
    const data = await lookAt(bench, w.vi.id);
    const done = await deleteWithData(bench, w.vi.id, data.fingerprint);
    expect(done).toEqual({
      status: 200,
      json: { status: "deleted", deleted: { layers: 2, maps: 1, files: 6, fileBytes: 60 } },
    });
    await expectGone(w);
    await expectOthersUntouched(w);
    expect(bench.api.queue.cancelled).toEqual(
      expect.arrayContaining(Object.values(w.jobs).map((id) => `run-of-${id}`)),
    );
    const log = await sql(
      `select action, entity_type, entity_id, title, details from karta.audit_events
       where actor_id = $1 and (entity_id = $2 or details -> 'withUser' ->> 'id' = $2)`,
      [bench.admin.id, w.vi.id],
    );
    const kinds = log.map((e) => `${e.action} ${e.entity_type}`).sort();
    expect(kinds).toEqual(
      [
        ...["delete layer", "delete layer", "delete map", "delete team", "delete user"],
        ...Array(6).fill("delete upload"),
        "delete_with_data user",
      ].sort(),
    );
    expect(log.find((e) => e.action === "delete" && e.entity_type === "user")).toMatchObject({
      title: w.vi.email,
      details: { withData: true, layers: { count: 2 }, maps: { count: 1 }, files: { count: 6 } },
    });
  });

  it("without the data, deletes the account alone and leaves the team", async () => {
    const w = await newWorld();
    const { status, json } = await call(bench, "DELETE", `/users/${w.vi.id}`);
    expect(status).toBe(200);
    expect(json).toEqual({
      status: "deleted",
      deleted: { layers: 0, maps: 0, files: 0, fileBytes: 0 },
    });
    expect(await count("karta.teams where id = $1", [w.team.id])).toBe(1);
    expect(await count("karta.maps where id = $1", [w.map])).toBe(1);
    expect(await count("karta.layers where id = $1", [w.own.id])).toBe(1);
    await expectOthersUntouched(w);
  });

  it("never touches a shared team, also when the person uploaded all of it", async () => {
    const vi = await addPerson(bench.testDb, `Solo${Date.now()}`, "publisher");
    const shared = await addTeam(bench.testDb, `Personal ${vi.name}`);
    await sql("insert into karta.team_members (team_id, user_id) values ($1, $2)", [
      shared.id,
      vi.id,
    ]);
    const file = await addFile(bench, { team: shared.id, by: vi.id });
    const layer = await addLayer(bench, { file, managers: [shared.id] });
    const map = await addMap(bench, vi.id, [layer.id]);
    const data = await lookAt(bench, vi.id);
    expect([data.team, data.layers, data.files, data.maps.length]).toEqual([null, [], [], 1]);
    expect((await deleteWithData(bench, vi.id, data.fingerprint)).status).toBe(200);
    expect(await count("karta.maps where id = $1", [map])).toBe(0);
    expect(await count("karta.layers where id = $1 and upload_id = $2", [layer.id, file.id])).toBe(
      1,
    );
    expect(await count("karta.teams where id = $1", [shared.id])).toBe(1);
    expect(bench.api.storage.objects.has(file.key)).toBe(true);
  });

  it("keeps a file that a job is loading into a layer that stays", async () => {
    const w = await newWorld();
    await sql(`update karta.jobs set upload_id = $1, type = 'vector_ingest' where id = $2`, [
      w.files.spare.id,
      w.otherJob,
    ]);
    const data = await lookAt(bench, w.vi.id);
    expect(data.files.map((f) => f.id)).not.toContain(w.files.spare.id);
    expect((await deleteWithData(bench, w.vi.id, data.fingerprint)).status).toBe(200);
    await expectOthersUntouched(w);
    expect(bench.api.storage.objects.has(w.files.spare.key)).toBe(true);
  });

  // --- Asking. ---

  it("needs a fingerprint, takes no unknown parameter, and refuses oneself", async () => {
    const { user } = await addPersonWithTeam(bench, "Vi");
    const refused = async (path: string) => {
      const { status, json } = await call(bench, "DELETE", `/users/${path}`);
      return `${status} ${json.error}`;
    };
    expect(await refused(`${user.id}?data=true`)).toBe("400 invalid_query");
    expect(await refused(`${user.id}?data=yes&fingerprint=x`)).toBe("400 invalid_query");
    expect(await refused(`${user.id}?fingerprint=x`)).toBe("400 invalid_query");
    expect(await refused(`${user.id}?date=true`)).toBe("400 invalid_query");
    expect(await refused(`${user.id}?data=true&fingerprint=x`)).toBe("409 data_changed");
    expect(await refused("nobody?data=true&fingerprint=x")).toBe("404 user_not_found");
    const { fingerprint } = await lookAt(bench, bench.admin.id);
    expect(await refused(`${bench.admin.id}?data=true&fingerprint=${fingerprint}`)).toBe(
      "409 cannot_change_self",
    );
    expect(await statusOf(user.id)).toBe("active");
    expect((await call(bench, "GET", "/users/nobody/data")).status).toBe(404);
  });

  it("asks separately when other people's maps lose layers", async () => {
    const w = await newWorld();
    await addToMap(bench, w.bobsMap, w.own.id);
    const data = await lookAt(bench, w.vi.id);
    expect(data.otherMaps).toEqual([
      {
        id: w.bobsMap,
        slug: expect.any(String),
        title: expect.any(String),
        owner: { id: w.bob.id, name: w.bob.name },
        layers: [{ id: w.own.id, title: expect.any(String) }],
      },
    ]);
    const refused = await deleteWithData(bench, w.vi.id, data.fingerprint);
    expect([refused.status, refused.json.error]).toEqual([409, "used_by_others"]);
    expect(refused.json.otherMaps).toEqual(data.otherMaps);
    expect(await statusOf(w.vi.id)).toBe("active");
    const done = await deleteWithData(bench, w.vi.id, data.fingerprint, { others: true });
    expect(done.status).toBe(200);
    await expectGone(w);
    await expectOthersUntouched(w);
  });

  it.each([
    ["a layer joins a shared team", (w: World) => give(w.own.id, w.shared.id)],
    ["a layer comes to the team", (w: World) => addLayer(bench, { managers: [w.team.id] })],
    ["another file comes", (w: World) => addFile(bench, { team: w.team.id, by: null })],
    ["another map", (w: World) => addMap(bench, w.vi.id, [])],
    ["someone else's map takes a layer", (w: World) => addToMap(bench, w.bobsMap, w.own.id)],
    ["a map becomes public", (w: World) => publish("maps", w.map)],
    ["a layer becomes public", (w: World) => publish("layers", w.own.id)],
    ["another team reads a layer", (w: World) => read(w.own.id, w.shared.id)],
    ["a map is shared with a team", (w: World) => share(w.map, w.shared.id)],
    ["someone joins the personal team", (w: World) => join(w.team.id, w.bob.id)],
  ] as [string, (w: World) => Promise<unknown>][])(
    "refuses when what goes changed since the look: %s",
    async (_, change) => {
      const w = await newWorld();
      const { fingerprint } = await lookAt(bench, w.vi.id);
      await change(w);
      const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint, { others: true });
      expect([status, json.error, json.started]).toEqual([409, "data_changed", false]);
      expect(await statusOf(w.vi.id)).toBe("active");
      expect(await count("karta.api_keys where user_id = $1", [w.vi.id])).toBe(3);
    },
  );

  const publish = (kind: "maps" | "layers", id: string) =>
    sql(`update karta.${kind} set visibility = 'public' where id = $1`, [id]);
  const share = (map: string, team: string) =>
    sql("insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, false)", [
      map,
      team,
    ]);
  const join = (team: string, person: string) =>
    sql("insert into karta.team_members (team_id, user_id) values ($1, $2)", [team, person]);
  const read = (layer: string, team: string) => givePermission(bench.testDb, team, layer, ["read"]);
  const enable = (id: string) => call(bench, "PATCH", `/users/${id}`, { status: "active" });
  const give = (layer: string, team: string) => givePermission(bench.testDb, team, layer, MANAGE);

  /** Does something once, just before the app sends a statement like this. */
  function meanwhile(like: RegExp, work: () => Promise<unknown>, skip = 0) {
    let done = false;
    let seen = 0;
    bench.statements.before = async (text) => {
      if (done || !like.test(text) || seen++ < skip) return;
      done = true;
      await work();
    };
    return () => expect(done, `${like} was sent`).toBe(true);
  }
  /** The first statement of deleting a layer or a map: before its lock. */
  const LOCK_LAYER = /from "karta"\."layers" where "karta"\."layers"\."id" = \$1 for update/;
  const LOCK_MAP = /from "karta"\."maps" where "karta"\."maps"\."id" = \$1 for update/;

  // --- What changes while it runs. ---

  it("keeps a layer that a shared team manages by the time it is its turn", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const happened = meanwhile(LOCK_MAP, () => give(w.own.id, w.shared.id));
    const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
    happened();
    expect([status, json.deleted?.layers, json.deleted?.files]).toEqual([200, 1, 5]);
    expect(await count("karta.layers where id = $1 and upload_id is not null", [w.own.id])).toBe(1);
    expect(await count(`karta_data.${w.own.table}`)).toBe(2);
    expect(bench.api.storage.objects.has((w.own.file as AddedFile).key)).toBe(true);
    expect(await statusOf(w.vi.id)).toBeUndefined();
  });

  it("stops before a layer that went into someone else's map, until an admin looks again", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const happened = meanwhile(LOCK_MAP, () => addToMap(bench, w.bobsMap, w.own.id));
    const stopped = await deleteWithData(bench, w.vi.id, fingerprint, { others: true });
    happened();
    expect([stopped.status, stopped.json.error, stopped.json.started]).toEqual([
      409,
      "data_changed",
      true,
    ]);
    expect(await count("karta.layers where id = $1", [w.own.id])).toBe(1);
    expect(await statusOf(w.vi.id)).toBe("disabled");
    // The same request changes nothing about that.
    const again = await deleteWithData(bench, w.vi.id, fingerprint, { others: true });
    expect([again.status, again.json.error]).toEqual([409, "data_changed"]);
    const { users } = (await call(bench, "GET", "/users")).json;
    expect(users.find((u: { id: string }) => u.id === w.vi.id)).toMatchObject({
      status: "disabled",
      deletionStarted: true,
      signsInWith: ["github"],
    });

    const fresh = await lookAt(bench, w.vi.id);
    expect([fresh.started, fresh.otherMaps.length]).toEqual([true, 1]);
    const asked = await deleteWithData(bench, w.vi.id, fresh.fingerprint);
    expect(asked.json.error).toBe("used_by_others");
    const done = await deleteWithData(bench, w.vi.id, fresh.fingerprint, { others: true });
    // How much, over both.
    expect(done.json.deleted).toEqual({ layers: 2, maps: 1, files: 6, fileBytes: 60 });
    await expectGone(w);
    await expectOthersUntouched(w);
  });

  it("stops at a layer that someone gives the team meanwhile", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    let late: AddedLayer | undefined;
    // While the team is locked and about to go would be too late: it waits.
    const happened = meanwhile(/update "karta"\."exports"/, async () => {
      late = await addLayer(bench, { managers: [w.team.id] });
    });
    const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
    happened();
    expect([status, json.error, json.started]).toEqual([409, "data_changed", true]);
    expect(await count("karta.layers where id = $1", [late?.id])).toBe(1);
    expect(await count("karta.teams where id = $1", [w.team.id])).toBe(1);
  });

  it("deletes the layers of a load that ends before it can be cancelled", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const loading = (w.files as unknown as Record<string, AddedFile>).loading as AddedFile;
    const made: AddedLayer[] = [];
    const happened = meanwhile(/update "karta"\."jobs" set "status" = /, async () => {
      made.push(await finishLoad(bench, w.jobs.load, w.team, loading));
      made.push(await finishLoad(bench, w.jobs.create, w.team, null));
    });
    const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
    happened();
    expect([status, json.deleted?.layers], JSON.stringify(json)).toEqual([200, 4]);
    expect(await count("karta.layers where id = any($1)", [made.map((l) => l.id)])).toBe(0);
    expect(await count("karta.uploads where id = $1 and status <> 'aborted'", [loading.id])).toBe(
      0,
    );
    await dropTables(bench);
    for (const { table } of made) {
      const [{ there }] = await sql("select to_regclass($1) is not null as there", [
        `karta_data.${table}`,
      ]);
      expect(there).toBe(false);
    }
    await expectOthersUntouched(w);
  });

  it("deletes the file that a schedule of theirs was fetching", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    let fetched: AddedFile | undefined;
    const happened = meanwhile(LOCK_MAP, async () => {
      fetched = await addFile(bench, {
        ...{ team: w.team.id, by: null, status: "pending", multipart: true },
        scheduleLayer: w.own.id,
      });
    });
    expect((await deleteWithData(bench, w.vi.id, fingerprint)).status).toBe(200);
    happened();
    expect([...bench.api.storage.multipart.values()]).not.toContain(fetched?.key);
    await expectGone(w);
  });

  it("shuts the person out at once, before anything is deleted", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const happened = meanwhile(LOCK_MAP, async () => {
      expect(await statusOf(w.vi.id)).toBe("disabled");
      expect(await count("karta.sessions where user_id = $1", [w.vi.id])).toBe(0);
      expect(
        await count("karta.api_keys where user_id = $1 and kind = 'personal'", [w.vi.id]),
      ).toBe(0);
      expect(await count("karta.maps where id = $1", [w.map])).toBe(1);
    });
    expect((await deleteWithData(bench, w.vi.id, fingerprint)).status).toBe(200);
    happened();
  });

  it("ends when an admin enables the person, and needs a fresh look then", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const happened = meanwhile(LOCK_LAYER, () => enable(w.vi.id), 1);
    const { json } = await deleteWithData(bench, w.vi.id, fingerprint);
    happened();
    expect(json.error).toBe("deletion_ended");
    expect((await deleteWithData(bench, w.vi.id, fingerprint)).json.error).toBe("data_changed");
    expect(await statusOf(w.vi.id)).toBe("active");
    const fresh = await lookAt(bench, w.vi.id);
    expect(fresh.started).toBe(false);
    expect((await deleteWithData(bench, w.vi.id, fresh.fingerprint)).status).toBe(200);
    await expectOthersUntouched(w);
  });

  it("stops when the admin is one no more", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const role = (name: string) =>
      sql("update karta.users set role = $1::karta.user_role where id = $2", [
        name,
        bench.admin.id,
      ]);
    try {
      const happened = meanwhile(LOCK_LAYER, () => role("publisher"), 1);
      const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
      happened();
      expect(status === 403 || status === 409, JSON.stringify(json)).toBe(true);
      expect(await count("karta.layers where id = $1", [w.registered.id])).toBe(1);
    } finally {
      await role("admin");
    }
    expect((await deleteWithData(bench, w.vi.id, fingerprint)).status).toBe(200);
    await expectGone(w);
  });

  it("does it once when asked twice at the same time", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const answers = await Promise.all(
      [1, 2, 3].map(() => deleteWithData(bench, w.vi.id, fingerprint)),
    );
    const codes = answers.map((a) => a.json.error ?? a.json.status);
    expect(codes).toContain("deleted");
    for (const code of codes) expect(["deleted", "user_not_found"]).toContain(code);
    expect(answers.find((a) => a.status === 200)?.json.deleted).toEqual({
      ...{ layers: 2, maps: 1, files: 6, fileBytes: 60 },
    });
    await expectGone(w);
    await expectOthersUntouched(w);
  });

  it("works for a bounded time, and the same request goes on", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const slow = shortRequests();
    const left: number[] = [];
    for (let n = 0; n < 40; n++) {
      const { status, json } = await deleteWithData(slow, w.vi.id, fingerprint);
      if (status === 200) {
        expect(json.deleted).toEqual({ layers: 2, maps: 1, files: 6, fileBytes: 60 });
        break;
      }
      expect([status, json.status]).toEqual([202, "unfinished"]);
      left.push(json.left.layers + json.left.maps + json.left.files);
    }
    expect(left.length).toBeGreaterThan(8);
    expect(left).toEqual([...left].sort((a, b) => b - a));
    await expectOthersUntouched(w);
    expect(await statusOf(w.vi.id)).toBeUndefined();
  });

  it("finds a late file after the account is gone, and forgets its upload after a week", async () => {
    const w = await newWorld();
    const { id, key } = w.files.pending;
    const { fingerprint } = await lookAt(bench, w.vi.id);
    expect((await deleteWithData(bench, w.vi.id, fingerprint)).status).toBe(200);
    // Sent with an address that was signed before.
    bench.api.storage.objects.set(key, 10);
    const age = (interval: string, of = id) =>
      sql("update karta.uploads set updated_at = now() - $2::interval where id = $1", [
        of,
        interval,
      ]);
    await age("2 hours");
    await bench.api.uploads.deleteLateFiles();
    expect(bench.api.storage.objects.has(key)).toBe(false);
    expect(await count("karta.uploads where id = $1", [id])).toBe(1);
    // One that is still somebody's is not forgotten.
    const other = await addFile(bench, { team: w.shared.id, by: w.bob.id, status: "aborted" });
    await age("8 days");
    await age("8 days", other.id);
    await bench.api.uploads.deleteLateFiles();
    expect(await count("karta.uploads where id = $1", [id])).toBe(0);
    expect(await count("karta.uploads where id = $1", [other.id])).toBe(1);
  });

  // --- Ending it, and ids in upper case. ---

  it.each([
    ["", (id: string) => id],
    [" by an id in upper case", (id: string) => id.toUpperCase()],
  ])("ends when an admin enables the person%s while jobs are cancelled", async (_, spell) => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const hook = afterCancel(bench, () => enable(spell(w.vi.id)));
    try {
      const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
      expect([status, json.error]).toEqual([409, "deletion_ended"]);
    } finally {
      hook.restore();
    }
    expect(hook.happened()).toBe(true);
    expect(await statusOf(w.vi.id)).toBe("active");
    expect(
      await count("karta.jobs where id = any($1) and status = 'cancelled'", [
        Object.values(w.jobs),
      ]),
    ).toBe(1);
    // What the panel sends when it only goes on: never a new beginning.
    const again = await deleteWithData(bench, w.vi.id, fingerprint, { goOn: true });
    expect([again.status, again.json.error]).toEqual([409, "deletion_ended"]);
    expect(await statusOf(w.vi.id)).toBe("active");
    expect(await count("karta.layers where id = $1", [w.own.id])).toBe(1);
    expect(await count("karta.maps where id = $1", [w.map])).toBe(1);
    expect((await lookAt(bench, w.vi.id)).started).toBe(false);
  });

  /** A server that answers after each single thing. */
  function shortRequests(): Bench {
    const quick = testApi(bench.db, { deletionBudgetMs: 0 });
    Object.assign(quick.storage, bench.api.storage);
    return { ...bench, api: { ...quick, storage: bench.api.storage } } as Bench;
  }

  it("does not answer that there is more to do when it was ended", async () => {
    const w = await newWorld();
    const slow = shortRequests();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const hook = afterCancel(slow, () => enable(w.vi.id));
    const { status, json } = await deleteWithData(slow, w.vi.id, fingerprint);
    hook.restore();
    expect([hook.happened(), status, json.error]).toEqual([true, 409, "deletion_ended"]);

    // Between two requests: the first says more, then an admin enables them.
    const fresh = await lookAt(bench, w.vi.id);
    expect((await deleteWithData(slow, w.vi.id, fresh.fingerprint)).status).toBe(202);
    await enable(w.vi.id.toUpperCase());
    const next = await deleteWithData(slow, w.vi.id, fresh.fingerprint, { goOn: true });
    expect([next.status, next.json.error]).toEqual([409, "deletion_ended"]);
    expect(await statusOf(w.vi.id)).toBe("active");
  });

  it("stops between two jobs when the admin is one no more", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const role = (name: string) =>
      sql("update karta.users set role = $1::karta.user_role where id = $2", [
        name,
        bench.admin.id,
      ]);
    const hook = afterCancel(bench, () => role("publisher"));
    try {
      const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
      expect([status, json.error]).toEqual([403, "admin_required"]);
    } finally {
      hook.restore();
      await role("admin");
    }
    expect(
      await count("karta.jobs where id = any($1) and status = 'cancelled'", [
        Object.values(w.jobs),
      ]),
    ).toBe(1);
    const done = await deleteWithData(bench, w.vi.id, fingerprint, { goOn: true });
    expect(done.status).toBe(200);
    await expectGone(w);
  });

  it("goes on only with a deletion that has begun", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint, { goOn: true });
    expect([status, json.error]).toEqual([409, "deletion_ended"]);
    expect(await statusOf(w.vi.id)).toBe("active");
    const wrong = await call(bench, "DELETE", `/users/${w.vi.id}?continue=true`);
    expect([wrong.status, wrong.json.error]).toEqual([400, "invalid_query"]);
  });

  it("takes ids in upper case", async () => {
    const w = await newWorld();
    const id = w.vi.id.toUpperCase();
    const { fingerprint } = await lookAt(bench, id);
    expect((await deleteWithData(bench, id, fingerprint)).status).toBe(200);
    await expectGone(w);
    const me = await call(
      bench,
      "DELETE",
      `/users/${bench.admin.id.toUpperCase()}?data=true&fingerprint=x`,
    );
    expect(me.json.error).toBe("cannot_change_self");
  });

  // --- Who else has it. ---

  it("shows what is public, the map keys that work, and who a map is shared with", async () => {
    const w = await newWorld();
    await publish("layers", w.own.id);
    await publish("maps", w.map);
    await share(w.map, w.shared.id);
    await share(w.map, w.team.id);
    await sql(
      `insert into karta.api_keys (name, kind, map_id, prefix, key_hash, expires_at, revoked_at) values
         ('old', 'map', $1, $2, $2, now() - interval '1 day', null),
         ('revoked', 'map', $1, $3, $3, null, now())`,
      [w.map, `d${w.vi.id}`, `e${w.vi.id}`],
    );
    const data = await lookAt(bench, w.vi.id);
    expect(data.maps).toEqual([
      expect.objectContaining({
        ...{ id: w.map, visibility: "public", keys: 1, teams: [w.shared.name] },
      }),
    ]);
    const visibility = Object.fromEntries(data.layers.map((l) => [l.id, l.visibility]));
    expect(visibility).toEqual({ [w.own.id]: "public", [w.registered.id]: "private" });
    expect((await deleteWithData(bench, w.vi.id, data.fingerprint)).status).toBe(200);
    await expectGone(w);
  });

  it.each([
    ["a map becomes public", (w: World) => publish("maps", w.map)],
    ["a map is shared", (w: World) => share(w.map, w.shared.id)],
    ["a layer becomes public", (w: World) => publish("layers", w.own.id)],
    ["another team reads a layer", (w: World) => read(w.own.id, w.shared.id)],
  ] as [string, (w: World) => Promise<unknown>][])(
    "stops for a fresh look when %s while it runs",
    async (_, change) => {
      const w = await newWorld();
      const { fingerprint } = await lookAt(bench, w.vi.id);
      // After the schedules, before the first map.
      const happened = meanwhile(LOCK_MAP, () => change(w));
      const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
      happened();
      expect([status, json.error, json.started]).toEqual([409, "data_changed", true]);
      expect(await count("karta.layers where id = $1", [w.own.id])).toBe(1);
    },
  );

  it("never begins from a look at a deletion that was ended since", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    expect((await deleteWithData(shortRequests(), w.vi.id, fingerprint)).status).toBe(202);
    const seen = await lookAt(bench, w.vi.id);
    expect(seen.started).toBe(true);
    await enable(w.vi.id);
    const { status, json } = await deleteWithData(bench, w.vi.id, seen.fingerprint);
    expect([status, json.error, json.started]).toEqual([409, "data_changed", false]);
    expect(await statusOf(w.vi.id)).toBe("active");
    expect(await count("karta.layers where id = $1", [w.own.id])).toBe(1);
  });

  it("leaves the jobs of a layer that a shared team manages by then", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const hook = afterCancel(bench, () => give(w.own.id, w.shared.id));
    const { status } = await deleteWithData(bench, w.vi.id, fingerprint);
    hook.restore();
    expect([hook.happened(), status]).toEqual([true, 200]);
    const jobs = await sql("select id, status::text from karta.jobs where id = any($1)", [
      Object.values(w.jobs),
    ]);
    const byId = Object.fromEntries(jobs.map((j) => [j.id, j.status]));
    expect(byId).toEqual({
      [w.jobs.load]: "cancelled",
      [w.jobs.build]: "running",
      // Theirs, on a layer that always stayed.
      [w.jobs.export]: "cancelled",
      [w.jobs.create]: "cancelled",
    });
    expect(await count("karta.layers where id = $1", [w.own.id])).toBe(1);
  });

  it("goes on although someone joined the personal team since", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    const slow = shortRequests();
    expect((await deleteWithData(slow, w.vi.id, fingerprint)).status).toBe(202);
    await join(w.team.id, w.bob.id);
    const done = await deleteWithData(bench, w.vi.id, fingerprint, { goOn: true });
    expect(done.status).toBe(200);
    await expectGone(w);
  });

  // --- Files that schedules fetch. ---

  it("keeps a file of nobody's that a layer of theirs was loaded from", async () => {
    const w = await newWorld();
    const file = await addFile(bench, { team: null, by: null });
    const layer = await addLayer(bench, { file, managers: [w.team.id] });
    await sql("update karta.uploads set schedule_layer_id = $1 where id = $2", [layer.id, file.id]);
    const data = await lookAt(bench, w.vi.id);
    expect(data.layers.map((l) => l.id)).toContain(layer.id);
    expect(data.files.map((f) => f.id)).not.toContain(file.id);
    expect((await deleteWithData(bench, w.vi.id, data.fingerprint)).status).toBe(200);
    await bench.api.uploads.deleteLeftScheduled();
    expect(await count("karta.uploads where id = $1", [file.id])).toBe(1);
    expect(bench.api.storage.objects.has(file.key)).toBe(true);
  });

  /** Short requests until the layer is gone, with its file still there. */
  async function untilLayerGone(w: World, fingerprint: string, layer: string): Promise<void> {
    const slow = shortRequests();
    for (let n = 0; n < 40; n++) {
      const { status } = await deleteWithData(slow, w.vi.id, fingerprint, { goOn: n > 0 });
      expect(status).toBe(202);
      if ((await count("karta.layers where id = $1", [layer])) === 0) return;
    }
    throw new Error("The layer never went.");
  }
  const fetchedBy = (file: string, layer: string) =>
    sql("update karta.uploads set schedule_layer_id = $1 where id = $2", [layer, file]);

  it("keeps the file of a deleted layer when an admin enables the person", async () => {
    const w = await newWorld();
    const file = w.own.file as AddedFile;
    await fetchedBy(file.id, w.own.id);
    const { fingerprint } = await lookAt(bench, w.vi.id);
    await untilLayerGone(w, fingerprint, w.own.id);
    await enable(w.vi.id);
    // The clean-up leaves a file alone while a job of its layer is open.
    await dropTables(bench);
    await bench.api.uploads.deleteLeftScheduled();
    expect(await count("karta.uploads where id = $1 and status = 'done'", [file.id])).toBe(1);
    expect(bench.api.storage.objects.has(file.key)).toBe(true);
  });

  it("deletes the file that a schedule loaded since the look, after its layer", async () => {
    const w = await newWorld();
    const { fingerprint } = await lookAt(bench, w.vi.id);
    expect((await deleteWithData(shortRequests(), w.vi.id, fingerprint)).status).toBe(202);
    const newer = await addFile(bench, { team: w.team.id, by: null, scheduleLayer: w.own.id });
    await sql("update karta.layers set upload_id = $1 where id = $2", [newer.id, w.own.id]);
    await untilLayerGone(w, fingerprint, w.own.id);
    const done = await deleteWithData(bench, w.vi.id, fingerprint, { goOn: true });
    expect([done.status, done.json.error]).toEqual([200, undefined]);
    expect(bench.api.storage.objects.has(newer.key)).toBe(false);
    await expectGone(w);
  });

  it("leaves alone what a schedule is fetching for a layer that stays", async () => {
    const w = await newWorld();
    const fetched = await addFile(bench, {
      ...{ team: w.team.id, by: null, status: "pending", multipart: true },
      scheduleLayer: w.both.id,
    });
    const data = await lookAt(bench, w.vi.id);
    expect(data.files.map((f) => f.id)).not.toContain(fetched.id);
    expect((await deleteWithData(bench, w.vi.id, data.fingerprint)).status).toBe(200);
    expect(await count("karta.uploads where id = $1 and status = 'pending'", [fetched.id])).toBe(1);
    expect([...bench.api.storage.multipart.values()]).toContain(fetched.key);
  });

  // --- Stopping at every step. ---

  describe("stopping", () => {
    const COMMIT = /^commit$/i;

    /** After a stop: either nothing has begun, or the account is there and disabled. */
    async function expectHalfway(w: World): Promise<void> {
      const status = await statusOf(w.vi.id);
      if (status === "active") {
        expect(await count("karta.maps where id = $1", [w.map])).toBe(1);
        expect(await count("karta.layers where id = $1", [w.own.id])).toBe(1);
      } else if (status === undefined) {
        // It was finished, and only the answer was lost.
        await expectGone(w);
      }
      await expectOthersUntouched(w);
    }

    async function goOn(w: World, fingerprint: string): Promise<void> {
      const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
      expect(["deleted", "user_not_found"], JSON.stringify([status, json])).toContain(
        json.status ?? json.error,
      );
      await expectGone(w);
      await expectOthersUntouched(w);
    }

    /** The server dies at the nth commit: before it is sent, or before its answer comes. */
    async function dieAt(nth: number, moment: "before" | "after"): Promise<boolean> {
      const w = await newWorld();
      const { fingerprint } = await lookAt(bench, w.vi.id);
      let commits = 0;
      let dead = false;
      const die = () => {
        dead = true;
        throw new Error("the server died");
      };
      const dying = (text: string) => COMMIT.test(text) && ++commits === nth && die();
      bench.statements.before = (text) => {
        // The database rolls back by itself what a dead server left open.
        if (dead && !/^rollback/i.test(text)) die();
        if (moment === "before") dying(text);
      };
      if (moment === "after") bench.statements.after = (text) => void (!dead && dying(text));
      const gone = () => {
        if (dead) throw new Error("the server died");
      };
      bench.api.storage.beforeDelete = gone;
      const enqueue = bench.api.queue.enqueue;
      bench.api.queue.enqueue = async (...args) => {
        gone();
        return enqueue(...args);
      };
      const { status } = await deleteWithData(bench, w.vi.id, fingerprint);
      bench.statements.reset();
      bench.api.storage.beforeDelete = undefined;
      bench.api.queue.enqueue = enqueue;
      if (!dead) {
        expect(status).toBe(200);
        return false;
      }
      expect(status, `commit ${nth}, ${moment}`).not.toBe(200);
      await expectHalfway(w);
      await goOn(w, fingerprint);
      return true;
    }

    it.each(["before", "after"] as const)(
      "goes on after the server died %s any commit",
      async (moment) => {
        let steps = 0;
        while (await dieAt(steps + 1, moment)) steps++;
        expect(steps).toBeGreaterThan(15);
      },
      300_000,
    );

    it("goes on after any single statement failed", async () => {
      // How many there are, then every fifth of them, each time from another start.
      let total = Number.POSITIVE_INFINITY;
      let stops = 0;
      for (let n = 1; n <= total; n += 5) {
        const w = await newWorld();
        const { fingerprint } = await lookAt(bench, w.vi.id);
        bench.statements.reset();
        bench.statements.before = (text, i) => {
          if (i === n && !/^rollback/i.test(text)) throw new Error("one statement failed");
        };
        const { json } = await deleteWithData(bench, w.vi.id, fingerprint);
        if (n === 1) expect(json?.status).not.toBe("deleted");
        const sent = bench.statements.count;
        bench.statements.reset();
        if (json?.status !== "deleted") stops++;
        else if (sent < n) total = sent;
        await expectHalfway(w);
        await goOn(w, fingerprint);
      }
      expect(stops).toBeGreaterThan(20);
    }, 300_000);

    it("says how to go on when storage fails, and goes on", async () => {
      const w = await newWorld();
      const { fingerprint } = await lookAt(bench, w.vi.id);
      bench.api.storage.beforeDelete = (key) => {
        if (key === w.files.spare.key) throw new Error("storage is away");
      };
      const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
      expect([status, json.error, json.step]).toEqual([503, "deletion_stopped", "deleting files"]);
      expect(json.message).toContain("Delete it again in the same way to go on.");
      expect(json.message).not.toContain("storage is away");
      expect(await count("karta.uploads where id = $1", [w.files.spare.id])).toBe(1);
      await expectHalfway(w);
      bench.api.storage.beforeDelete = undefined;
      await goOn(w, fingerprint);
    });

    it("leaves no table behind when Hatchet was away", async () => {
      const w = await newWorld();
      const { fingerprint } = await lookAt(bench, w.vi.id);
      bench.api.queue.failWith = new Error("Hatchet is away");
      for (let n = 0; n < 2; n++) {
        const { status, json } = await deleteWithData(bench, w.vi.id, fingerprint);
        expect([status, json.error]).toEqual([503, "deletion_stopped"]);
        expect(await statusOf(w.vi.id)).toBe("disabled");
      }
      bench.api.queue.failWith = undefined;
      await goOn(w, fingerprint);
    });
  });
});
