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
import { createLayerRegistry, type Layer } from "../registry/layers.js";
import { fakeQueue } from "../testing/fakes.js";
import { addPerson, addTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import { teamUnreadableLayers } from "./readable.js";
import { createMapService, type MapActor, type MapService } from "./service.js";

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
    expect(error.details).toEqual({ layers: [{ id: pipes.id, title: pipes.title }] });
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
    expect(choices).toEqual([
      { id: field, name: "Field", shared: null, unreadable: [pipesRef] },
      { id: planning, name: "Planning", shared: null, unreadable: [pipesRef] },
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
    expect(ours(after).map((r) => (r as (typeof after)[number]).shared)).toEqual([
      null,
      { grants: true },
    ]);

    const cached = await eventually(
      async () => (await cache.current()).mapsById.get(map.id),
      (m) => m?.teams.get(planning) === true,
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
      (m) => m?.teams.get(planning) === true,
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
});
