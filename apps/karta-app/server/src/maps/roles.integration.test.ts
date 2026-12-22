/**
 * Maps shared with roles (D-133), against PostgreSQL: who may share, what an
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
import { createRoleService } from "../roles/service.js";
import { fakeQueue } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import { roleUnreadableLayers } from "./readable.js";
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

describe.skipIf(!adminUrl)("maps shared with roles (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let maps: MapService;
  let cache: CatalogCache;
  let parks: Layer;
  let pipes: Layer;
  let planning: string;
  let field: string;
  let adminRole: string;
  let owner: MapActor;
  let member: MapActor;
  let outsider: MapActor;
  let roleUnreadable: ReturnType<typeof roleUnreadableLayers>;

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
    const roles = createRoleService(db);
    planning = (await roles.create({ name: "Planning" })).id;
    field = (await roles.create({ name: "Field" })).id;
    adminRole = (await roles.list()).find((r) => r.isAdmin)?.id ?? "";
    // Planning reads parks where kind = big; Field reads parks whole. Nobody reads pipes.
    await testDb.query(
      "superuser",
      `insert into karta.permissions (role_id, layer_id, action, row_filter) values
        ('${planning}', '${parks.id}', 'read', '{"attr":"kind","op":"eq","value":"big"}'),
        ('${field}', '${parks.id}', 'read', null)`,
    );
    const users = await testDb.query(
      "superuser",
      `insert into karta.users (name, email, role_id) values
        ('Olga', 'olga@example.test', '${field}'),
        ('Mia', 'mia@example.test', '${planning}'),
        ('Otto', 'otto@example.test', '${field}')
       returning id`,
    );
    const [olga = "", mia = "", otto = ""] = users.rows.map((r: { id: string }) => r.id);
    const actor = (id: string, roleId: string): MapActor => ({
      id,
      isAdmin: false,
      roleId,
      unreadable: async () => [],
    });
    owner = actor(olga, field);
    member = actor(mia, planning);
    outsider = actor(otto, field);
    maps = createMapService(db);
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
    roleUnreadable = roleUnreadableLayers(cache);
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

  const tokenFor = (roleId: string): TileCaller => ({
    kind: "token",
    claims: { sub: "someone", role: roleId, admin: false },
    expiresAt: new Date(Date.now() + 60_000),
  });

  it("lets an owner share only with a role that reads every layer, and grants nothing", async () => {
    const map = await maps.create({ title: "Parks", layerIds: [parks.id] }, owner.id, owner);
    // Planning reads parks (by its rule), so the owner may share.
    const shared = await maps.shareWithRole(map.id, planning, {}, roleUnreadable, owner);
    expect(shared.roles).toEqual([{ id: planning, name: "Planning", grants: false }]);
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
    const error = await refused(maps.shareWithRole(map.id, planning, {}, roleUnreadable, owner));
    expect(error).toMatchObject({ status: 409, code: "role_cannot_read" });
    expect(error.details).toEqual({ layers: [{ id: pipes.id, title: pipes.title }] });
  });

  it("asks an admin before a share grants layers, then grants them whole and locks the owner out", async () => {
    const map = await maps.create(
      { title: "Utilities", layerIds: [parks.id, pipes.id] },
      owner.id,
      owner,
    );
    // The Share dialog's list: every non-admin role, what it can't read, whether shared.
    const ours = (list: { id: string }[]) =>
      list.filter((r) => r.id === field || r.id === planning);
    const choices = ours(await maps.roleChoices(map.id, roleUnreadable, owner));
    const pipesRef = { id: pipes.id, title: pipes.title };
    expect(choices).toEqual([
      { id: field, name: "Field", shared: null, unreadable: [pipesRef] },
      { id: planning, name: "Planning", shared: null, unreadable: [pipesRef] },
    ]);
    expect(await refused(maps.roleChoices(map.id, roleUnreadable, member))).toMatchObject({
      status: 404,
    });

    const asked = await refused(maps.shareWithRole(map.id, planning, {}, roleUnreadable));
    expect(asked).toMatchObject({ status: 409, code: "share_grants_layers" });
    expect(asked.details).toEqual({ layers: [{ id: pipes.id, title: pipes.title }] });

    const shared = await maps.shareWithRole(
      map.id,
      planning,
      { grantLayers: true },
      roleUnreadable,
    );
    expect(shared.roles).toEqual([{ id: planning, name: "Planning", grants: true }]);
    const after = await maps.roleChoices(map.id, roleUnreadable);
    expect(ours(after).map((r) => (r as (typeof after)[number]).shared)).toEqual([
      null,
      { grants: true },
    ]);

    const cached = await eventually(
      async () => (await cache.current()).mapsById.get(map.id),
      (m) => m?.roles.get(planning) === true,
    );
    if (!cached) throw new Error("not cached");
    const snapshot = await cache.current();
    const read = (layer: Layer, role = planning) =>
      layerAccess(tokenFor(role), snapshot.layersById.get(layer.id) as never, cached, snapshot);
    // Pipes whole through the map; parks still by Planning's own rule.
    expect(read(pipes)).toEqual({ read: true, rowFilter: null });
    expect(read(parks)).toMatchObject({ read: true, rowFilter: { attr: "kind" } });
    // Not without the map, and not for another role.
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
    const unshared = await maps.unshareRole(map.id, planning, owner);
    expect(unshared.roles).toEqual([]);
    await maps.update(map.id, { title: "Mine again" }, owner);
  });

  it("shows members the maps shared with their role, read-only, and nobody else", async () => {
    const map = await maps.create({ title: "Team map", layerIds: [parks.id] }, owner.id, owner);
    expect((await maps.list(member)).some((m) => m.id === map.id)).toBe(false);
    expect(await refused(maps.get(map.id, member))).toMatchObject({ status: 404 });

    await maps.shareWithRole(map.id, planning, {}, roleUnreadable, owner);
    expect((await maps.list(member)).some((m) => m.id === map.id)).toBe(true);
    expect((await maps.get(map.id, member)).title).toBe("Team map");
    // Readable, so 403 rather than 404 when they try to change it or share it on.
    expect(await refused(maps.update(map.id, { title: "x" }, member))).toMatchObject({
      status: 403,
    });
    expect(
      await refused(maps.shareWithRole(map.id, field, {}, roleUnreadable, member)),
    ).toMatchObject({ status: 403 });
    expect(await refused(maps.unshareRole(map.id, planning, member))).toMatchObject({
      status: 403,
    });
    // A user of another role, not the owner, still doesn't see it.
    expect((await maps.list(outsider)).some((m) => m.id === map.id)).toBe(false);
  });

  it("refuses admin roles and unknown roles, and forgets shares with a deleted role", async () => {
    const map = await maps.create({ title: "Roles", layerIds: [parks.id] }, owner.id, owner);
    expect(await refused(maps.shareWithRole(map.id, adminRole, {}, roleUnreadable))).toMatchObject({
      status: 400,
      code: "admin_role",
    });
    expect(
      await refused(
        maps.shareWithRole(map.id, "00000000-0000-4000-8000-000000000000", {}, roleUnreadable),
      ),
    ).toMatchObject({ status: 404, code: "role_not_found" });
    const roles = createRoleService(db);
    const temp = await roles.create({ name: "Temporary" });
    await maps.shareWithRole(map.id, temp.id, { grantLayers: true }, roleUnreadable);
    expect((await maps.get(map.id)).roles).toMatchObject([{ name: "Temporary", grants: true }]);
    await roles.remove(temp.id);
    expect((await maps.get(map.id)).roles).toEqual([]);
  });
});
