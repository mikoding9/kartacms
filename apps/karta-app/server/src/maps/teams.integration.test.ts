/**
 * Maps shared with teams (D-133, D-165), against PostgreSQL: who may share, what an
 * owner's share is refused, what members see, and what the catalog gives the
 * tile path.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatalogCache, loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { createPermissionService, type PermissionService } from "../permissions/service.js";
import { createLayerRegistry, type Layer, type LayerRegistry } from "../registry/layers.js";
import { fakeQueue } from "../testing/fakes.js";
import { addPerson, addTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import { teamUnreadableLayers } from "./readable.js";
import { createMapService, type MapActor, type MapJson, type MapService } from "./service.js";

const USER_TABLES = `
  create schema town;
  create table town.parks (id integer primary key, kind text, geom geometry(Point, 4326));
  insert into town.parks values (1, 'big', 'SRID=4326;POINT(10 50)'), (2, 'small', 'SRID=4326;POINT(11 50)');
  create table town.pipes (id integer primary key, geom geometry(Point, 4326));
  insert into town.pipes values (1, 'SRID=4326;POINT(10 51)');
  grant usage on schema town to karta_app;
  grant select on all tables in schema town to karta_app;
`;

describe.skipIf(!adminUrl)("maps shared with teams (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let maps: MapService;
  let cache: CatalogCache;
  let parks: Layer;
  let pipes: Layer;
  let planning: string;
  let field: string;
  let owner: MapActor;
  let member: MapActor;
  let outsider: MapActor;
  let teamUnreadable: ReturnType<typeof teamUnreadableLayers>;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    parks = await registry.registerTable({ schema: "town", table: "parks" });
    pipes = await registry.registerTable({ schema: "town", table: "pipes" });
    const planningTeam = await addTeam(testDb, "Planning");
    const fieldTeam = await addTeam(testDb, "Field");
    planning = planningTeam.id;
    field = fieldTeam.id;
    // Planning reads parks where kind = big; Field reads parks whole. Nobody reads pipes.
    await testDb.query(
      "superuser",
      `insert into karta.permissions (team_id, layer_id, action, row_filter) values
        ('${planning}', '${parks.id}', 'read', '{"attr":"kind","op":"eq","value":"big"}'),
        ('${field}', '${parks.id}', 'read', null)`,
    );
    const actor = async (
      name: string,
      teams: { id: string; name: string }[],
    ): Promise<MapActor> => ({
      id: (await addPerson(testDb, name, "viewer", teams)).id,
      isAdmin: false,
      teamIds: teams.map((t) => t.id),
      unreadable: async () => [],
      key: undefined,
    });
    owner = await actor("Olga", [fieldTeam]);
    member = await actor("Mia", [planningTeam]);
    outsider = await actor("Otto", [fieldTeam]);
    maps = createMapService(db);
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
    teamUnreadable = teamUnreadableLayers(cache);
  });
  afterAll(async () => {
    await cache?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });

  const refused = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("expected an ApiError");
      },
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return { status: e.status, code: e.code, details: e.details };
      },
    );

  async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const v = await read();
      if (ok(v) || Date.now() > deadline) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const tokenFor = (...teams: string[]): TileCaller => ({
    kind: "token",
    claims: { sub: "someone", teams, admin: false },
    expiresAt: new Date(Date.now() + 60_000),
  });

  it("lets an owner share only with a team that reads every layer, and grants nothing", async () => {
    const map = await maps.create({ title: "Parks", layerIds: [parks.id] }, owner.id, owner);
    // Planning reads parks (by its rule), so the owner may share.
    const shared = await maps.shareWithTeam(map.id, planning, {}, teamUnreadable, owner);
    expect(shared.teams).toEqual([{ id: planning, name: "Planning", grants: false }]);
    // The owner still edits it: their share grants nothing.
    await maps.update(map.id, { title: "Parks (team)" }, owner);

    // Adding pipes, which Planning can't read: the owner's share never reaches it.
    const withPipes = await maps.get(map.id, owner);
    await maps.replace(
      map.id,
      {
        revision: withPipes.revision,
        slug: withPipes.slug,
        title: withPipes.title,
        description: null,
        basemapId: null,
        noBasemap: true,
        view: null,
        layers: [parks.id, pipes.id].map((layerId) => ({
          layerId,
          styleId: null,
          visible: true,
          opacity: 1,
        })),
      },
      owner,
    );
    const cached = await eventually(
      async () => (await cache.current()).mapsById.get(map.id),
      (m) => m?.layers.length === 2,
    );
    if (!cached) throw new Error("not cached");
    const snapshot = await cache.current();
    const read = (layer: Layer) =>
      layerAccess(tokenFor(planning), snapshot.layersById.get(layer.id) as never, cached, snapshot);
    expect(read(parks)).toEqual({
      read: true,
      rowFilter: { attr: "kind", op: "eq", value: "big" },
    });
    expect(read(pipes)).toEqual({ read: false });

    // Now Planning can't read every layer: the owner can't share with it again.
    const error = await refused(maps.shareWithTeam(map.id, planning, {}, teamUnreadable, owner));
    expect(error).toMatchObject({ status: 409, code: "team_cannot_read" });
    // The owner's team can't read it either: they aren't told its title (D-170).
    expect(error.details).toEqual({ layers: [{ id: pipes.id, title: null }] });
  });

  it("shows other people's personal teams to admins only (D-195)", async () => {
    const mine = await addTeam(testDb, "Olga's own");
    const theirs = await addTeam(testDb, "Mia's own");
    await testDb.query("superuser", "update karta.teams set personal = true where id = any($1)", [
      [mine.id, theirs.id],
    ]);
    await testDb.query(
      "superuser",
      "insert into karta.team_members (team_id, user_id) values ($1, $2)",
      [mine.id, owner.id],
    );
    const map = await maps.create({ title: "Mine" }, owner.id, owner);
    const seen = async (by?: MapActor) =>
      (await maps.teamChoices(map.id, teamUnreadable, by)).map((t) => t.name);
    expect(await seen(owner)).toEqual(["Field", "Olga's own", "Planning"]);
    expect(await seen()).toEqual(["Field", "Mia's own", "Olga's own", "Planning"]);
    const share = (team: string, by?: MapActor) =>
      maps.shareWithTeam(map.id, team, {}, teamUnreadable, by);
    expect(await refused(share(theirs.id, owner))).toMatchObject({
      status: 404,
      code: "team_not_found",
    });
    await share(mine.id, owner);
    // An admin's share with it is the owner's to see and to end.
    await share(theirs.id);
    expect(await seen(owner)).toContain("Mia's own");
    await maps.unshareTeam(map.id, theirs.id, owner);
    expect(await seen(owner)).not.toContain("Mia's own");
    await testDb.query("superuser", "delete from karta.teams where personal");
  });

  it("asks an admin before a share grants layers, then grants them whole and locks the owner out", async () => {
    const map = await maps.create(
      { title: "Utilities", layerIds: [parks.id, pipes.id] },
      owner.id,
      owner,
    );
    // The Share dialog's list: every team, what it can't read, whether shared.
    const ours = (list: { id: string }[]) =>
      list.filter((r) => r.id === field || r.id === planning);
    const choices = ours(await maps.teamChoices(map.id, teamUnreadable, owner));
    const pipesRef = { id: pipes.id, title: pipes.title };
    // No title for the owner, whose team can't read it either (D-170).
    const unnamed = { id: pipes.id, title: null };
    expect(choices).toEqual([
      { id: field, name: "Field", shared: null, unreadable: [unnamed], granted: [] },
      { id: planning, name: "Planning", shared: null, unreadable: [unnamed], granted: [] },
    ]);
    expect(await refused(maps.teamChoices(map.id, teamUnreadable, member))).toMatchObject({
      status: 404,
    });

    const asked = await refused(maps.shareWithTeam(map.id, planning, {}, teamUnreadable));
    expect(asked).toMatchObject({ status: 409, code: "share_grants_layers" });
    expect(asked.details).toEqual({ layers: [{ id: pipes.id, title: pipes.title }] });

    const shared = await maps.shareWithTeam(
      map.id,
      planning,
      { grantLayers: true },
      teamUnreadable,
    );
    expect(shared.teams).toEqual([{ id: planning, name: "Planning", grants: true }]);
    const after = await maps.teamChoices(map.id, teamUnreadable);
    // Shared, it reads pipes through this map: granted, no longer unreadable.
    expect(ours(after)).toEqual([
      { id: field, name: "Field", shared: null, unreadable: [pipesRef], granted: [] },
      {
        id: planning,
        name: "Planning",
        shared: { grants: true },
        unreadable: [],
        granted: [pipesRef],
      },
    ]);

    const cached = await eventually(
      async () => (await cache.current()).mapsById.get(map.id),
      (m) => m?.teams.get(planning)?.has(pipes.id) === true,
    );
    if (!cached) throw new Error("not cached");
    const snapshot = await cache.current();
    const read = (layer: Layer, team = planning) =>
      layerAccess(tokenFor(team), snapshot.layersById.get(layer.id) as never, cached, snapshot);
    // Pipes whole through the map; parks still by Planning's own rule.
    expect(read(pipes)).toEqual({ read: true, rowFilter: null });
    expect(read(parks)).toMatchObject({ read: true, rowFilter: { attr: "kind" } });
    // Not without the map, and not for another team.
    expect(
      layerAccess(
        tokenFor(planning),
        snapshot.layersById.get(pipes.id) as never,
        undefined,
        snapshot,
      ),
    ).toEqual({ read: false });
    expect(read(pipes, field)).toEqual({ read: false });

    // An admin's share exposes the layers, as a map key does: the owner can't edit (D-113).
    expect(await refused(maps.update(map.id, { title: "Mine" }, owner))).toMatchObject({
      status: 403,
      code: "admin_required",
    });
    // Narrowing is always allowed: the owner can stop the share.
    const unshared = await maps.unshareTeam(map.id, planning, owner);
    expect(unshared.teams).toEqual([]);
    await maps.update(map.id, { title: "Mine again" }, owner);
  });

  it("shows members the maps shared with their team, read-only, and nobody else", async () => {
    const map = await maps.create({ title: "Team map", layerIds: [parks.id] }, owner.id, owner);
    expect((await maps.list(member)).some((m) => m.id === map.id)).toBe(false);
    expect(await refused(maps.get(map.id, member))).toMatchObject({ status: 404 });

    await maps.shareWithTeam(map.id, planning, {}, teamUnreadable, owner);
    expect((await maps.list(member)).some((m) => m.id === map.id)).toBe(true);
    expect((await maps.get(map.id, member)).title).toBe("Team map");
    // Readable, so 403 rather than 404 when they try to change it or share it on.
    expect(await refused(maps.update(map.id, { title: "x" }, member))).toMatchObject({
      status: 403,
    });
    expect(
      await refused(maps.shareWithTeam(map.id, field, {}, teamUnreadable, member)),
    ).toMatchObject({ status: 403 });
    expect(await refused(maps.unshareTeam(map.id, planning, member))).toMatchObject({
      status: 403,
    });
    // Someone in another team, not the owner, still doesn't see it.
    expect((await maps.list(outsider)).some((m) => m.id === map.id)).toBe(false);
  });

  it("refuses an unknown team, and forgets shares with a deleted one", async () => {
    const map = await maps.create({ title: "Teams", layerIds: [parks.id] }, owner.id, owner);
    for (const id of ["00000000-0000-4000-8000-000000000000", "nope"]) {
      expect(await refused(maps.shareWithTeam(map.id, id, {}, teamUnreadable))).toMatchObject({
        status: 404,
        code: "team_not_found",
      });
    }
    const temp = await addTeam(testDb, "Temporary");
    await maps.shareWithTeam(map.id, temp.id, { grantLayers: true }, teamUnreadable);
    expect((await maps.get(map.id)).teams).toMatchObject([{ name: "Temporary", grants: true }]);
    await testDb.query("superuser", "delete from karta.teams where id = $1", [temp.id]);
    expect((await maps.get(map.id)).teams).toEqual([]);
  });

  it("shows someone in several teams what any of them is given (D-166)", async () => {
    const both: MapActor = { ...member, teamIds: [field, planning] };
    const nobody: MapActor = { ...member, teamIds: [] };
    const map = await maps.create({ title: "One of two", layerIds: [parks.id] }, owner.id, owner);
    await maps.shareWithTeam(map.id, planning, {}, teamUnreadable, owner);
    for (const actor of [both, { ...both, teamIds: [planning, field] }]) {
      expect((await maps.list(actor)).filter((m) => m.id === map.id)).toHaveLength(1);
      expect((await maps.get(map.id, actor)).id).toBe(map.id);
    }
    expect(await refused(maps.get(map.id, nobody))).toMatchObject({ status: 404 });
    expect((await maps.list(nobody)).some((m) => m.id === map.id)).toBe(false);

    // Through an admin's share with Planning, pipes; parks whole, because Field reads it so.
    const utilities = await maps.create({ title: "Both", layerIds: [parks.id, pipes.id] }, null);
    await maps.shareWithTeam(utilities.id, planning, { grantLayers: true }, teamUnreadable);
    const cached = await eventually(
      async () => (await cache.current()).mapsById.get(utilities.id),
      (m) => m?.teams.get(planning)?.has(pipes.id) === true,
    );
    if (!cached) throw new Error("not cached");
    const snapshot = await cache.current();
    for (const caller of [tokenFor(planning, field), tokenFor(field, planning)]) {
      for (const layer of [parks, pipes]) {
        expect(
          layerAccess(caller, snapshot.layersById.get(layer.id) as never, cached, snapshot),
        ).toEqual({ read: true, rowFilter: null });
      }
    }
  });

  describe("what an admin's share grants (D-168)", () => {
    const BIG = { attr: "kind", op: "eq", value: "big" };
    const document = (map: MapJson, layers: Layer[]) => ({
      revision: map.revision,
      slug: map.slug,
      title: map.title,
      description: null,
      basemapId: null,
      noBasemap: true,
      view: null,
      layers: layers.map((l) => ({ layerId: l.id, styleId: null, visible: true, opacity: 1 })),
    });
    const save = async (mapId: string, layers: Layer[], grantLayers = true) =>
      maps.replace(mapId, { ...document(await maps.get(mapId), layers), grantLayers });
    const granted = async (mapId: string, teamId: string): Promise<string[]> =>
      (
        await testDb.query(
          "superuser",
          "select granted_layer_ids as ids from karta.map_teams where map_id = $1 and team_id = $2",
          [mapId, teamId],
        )
      ).rows[0]?.ids;
    const through = async (mapId: string, layer: Layer, teamId: string) => {
      const snapshot = await loadCatalog(db, () => {});
      const cached = snapshot.layersById.get(layer.id);
      if (!cached) throw new Error("no layer");
      return layerAccess(tokenFor(teamId), cached, snapshot.mapsById.get(mapId), snapshot);
    };
    /** A map with parks and pipes, shared by an admin with a new team. */
    const shareWith = async (name: string, rule?: unknown) => {
      const team = await addTeam(testDb, name);
      if (rule !== undefined) await permissions.put(parks.id, team.id, rule);
      const map = await maps.create({ title: name, layerIds: [parks.id, pipes.id] }, null);
      await maps.shareWithTeam(map.id, team.id, { grantLayers: true }, freshUnreadable);
      return { team: team.id, map: map.id };
    };
    let permissions: PermissionService;
    let registry: LayerRegistry;
    let freshUnreadable: ReturnType<typeof teamUnreadableLayers>;
    beforeAll(() => {
      permissions = createPermissionService(db);
      registry = createLayerRegistry(db, {
        dataSchema: "karta_data",
        jobs: createJobService(db, fakeQueue()),
      });
      freshUnreadable = teamUnreadableLayers({ current: () => loadCatalog(db, () => {}) });
    });

    it("never opens a layer when the team's permission on it goes", async () => {
      const { team, map } = await shareWith("Loses it", BIG);
      expect(await granted(map, team)).toEqual([pipes.id]);
      expect(await through(map, parks, team)).toEqual({ read: true, rowFilter: BIG });

      await permissions.remove(parks.id, team);
      expect(await through(map, parks, team)).toEqual({ read: false });
      expect(await through(map, pipes, team)).toEqual({ read: true, rowFilter: null });

      // An admin shares it again, and is asked again.
      expect(await refused(maps.shareWithTeam(map, team, {}, freshUnreadable))).toMatchObject({
        code: "share_grants_layers",
      });
      await maps.shareWithTeam(map, team, { grantLayers: true }, freshUnreadable);
      expect(await through(map, parks, team)).toEqual({ read: true, rowFilter: null });
    });

    it("never opens it when a switch to cached drops the rule", async () => {
      const { team, map } = await shareWith("Cached", BIG);
      await registry.update(parks.id, { mode: "cached", dropRowRules: true }, null);
      try {
        expect(await through(map, parks, team)).toEqual({ read: false });
      } finally {
        await registry.update(parks.id, { mode: "live" }, null);
        // The other tests' permissions, dropped with it.
        await permissions.put(parks.id, planning, BIG);
      }
    });

    it("takes a layer out once the team has a permission on it, and tells the catalog", async () => {
      const { team, map } = await shareWith("Given one");
      expect(await granted(map, team)).toEqual([parks.id, pipes.id]);
      const client = await db.$client.connect();
      const seen: unknown[] = [];
      client.on("notification", (n) => seen.push(JSON.parse(n.payload ?? "")));
      await client.query("listen karta_catalog");
      await permissions.put(pipes.id, team, null);
      await client.query("select 1");
      await client.query("unlisten *");
      client.release();
      expect(seen).toContainEqual({ entity: "map", id: map, action: "update" });
      expect(await granted(map, team)).toEqual([parks.id]);
      await permissions.remove(pipes.id, team);
      expect(await through(map, pipes, team)).toEqual({ read: false });
      expect(await through(map, parks, team)).toEqual({ read: true, rowFilter: null });
    });

    it("follows an admin's save: added layers are granted, removed ones are not", async () => {
      const { team, map } = await shareWith("Edited", BIG);
      await permissions.remove(parks.id, team);
      // Saved with the same layers: a lost one is not granted again.
      await save(map, [pipes, parks]);
      expect(await granted(map, team)).toEqual([pipes.id]);
      await save(map, [parks]);
      expect(await granted(map, team)).toEqual([]);
      await save(map, [parks, pipes]);
      expect(await granted(map, team)).toEqual([pipes.id]);
      // A layer the team has a permission on is not granted when it is added.
      await save(map, [parks]);
      await permissions.put(pipes.id, team, null);
      await save(map, [parks, pipes]);
      expect(await granted(map, team)).toEqual([]);
    });

    it("asks an admin before a save grants an added layer, naming teams and layers", async () => {
      const { team, map } = await shareWith("Asked", BIG);
      await save(map, [parks]);
      const before = await maps.get(map);
      expect(await refused(save(map, [parks, pipes], false))).toEqual({
        status: 409,
        code: "share_grants_layers",
        details: {
          teams: [{ id: team, name: "Asked", layers: [{ id: pipes.id, title: pipes.title }] }],
        },
      });
      // Nothing was stored.
      expect(await maps.get(map)).toEqual(before);
      expect(await granted(map, team)).toEqual([]);
      // A public layer needs no question, and is granted all the same.
      const visibility = (v: string) =>
        testDb.query("superuser", "update karta.layers set visibility = $1 where id = $2", [
          v,
          pipes.id,
        ]);
      await visibility("public");
      try {
        await save(map, [parks, pipes], false);
        expect(await granted(map, team)).toEqual([pipes.id]);
      } finally {
        await visibility("private");
      }
      // One already granted isn't asked about again, nor one the team has a permission on.
      await save(map, [pipes, parks], false);
      expect(await granted(map, team)).toEqual([pipes.id]);
    });

    it("records nothing for an owner's share, also when the owner adds a layer", async () => {
      const map = await maps.create({ title: "Owner's", layerIds: [parks.id] }, owner.id, owner);
      await maps.shareWithTeam(map.id, field, {}, freshUnreadable, owner);
      await maps.replace(map.id, document(map, [parks, pipes]), owner);
      expect(await granted(map.id, field)).toEqual([]);
      expect(await through(map.id, pipes, field)).toEqual({ read: false });
    });

    it("waits for a permission being given before it grants, so the layer stays out", async () => {
      const { team, map } = await shareWith("Waits");
      const blocker = await db.$client.connect();
      const settled = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        // Holds the share, so the permission is stored but not committed yet.
        await blocker.query("begin");
        await blocker.query(
          "select 1 from karta.map_teams where map_id = $1 and team_id = $2 for update",
          [map, team],
        );
        const given = permissions.put(parks.id, team, null);
        await settled(150);
        const shared = maps.shareWithTeam(map, team, { grantLayers: true }, freshUnreadable);
        await settled(150);
        await blocker.query("commit");
        await Promise.all([given, shared]);
      } finally {
        await blocker.query("rollback");
        blocker.release();
      }
      expect(await granted(map, team)).toEqual([pipes.id]);
    });

    it("never both grants a layer and leaves its permission, when the two race", async () => {
      const team = (await addTeam(testDb, "Races")).id;
      const map = (await maps.create({ title: "Races", layerIds: [parks.id] }, null)).id;
      for (let i = 0; i < 15; i++) {
        await Promise.all([
          maps.shareWithTeam(map, team, { grantLayers: true }, freshUnreadable),
          permissions.put(parks.id, team, null),
        ]);
        expect(await granted(map, team)).toEqual([]);
        await Promise.all([save(map, [parks, pipes]), permissions.put(pipes.id, team, null)]);
        expect(await granted(map, team)).toEqual([]);
        await permissions.remove(parks.id, team);
        await permissions.remove(pipes.id, team);
        await save(map, [parks]);
        await maps.unshareTeam(map, team);
      }
    });
  });
});
