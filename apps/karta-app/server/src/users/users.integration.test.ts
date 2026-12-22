/**
 * Users, roles, invite links, accounts and non-admin maps and keys against
 * PostgreSQL (D-082, D-083, D-085), signed in through better-auth.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { type Auth, createAuth } from "../auth/auth.js";
import { ensureFirstAdmin } from "../auth/bootstrap.js";
import { sessionResolver } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { createApiKeyService } from "../keys/service.js";
import type { Mailer, MailMessage } from "../mail/mailer.js";
import { createMapService } from "../maps/service.js";
import { createLayerRegistry, type Layer } from "../registry/layers.js";
import { createRoleService } from "../roles/service.js";
import { noBundledGlyphs, snapshotOf, unusedService } from "../testing/catalog.js";
import { fakeQueue, fakeStorage } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { liveTileService } from "../tiles/cached.js";
import { createLiveTileEngine } from "../tiles/live.js";
import { createTileTokenService } from "../tiles/token.js";
import { createUserService, type LinkJson, type UserJson, type UserService } from "./service.js";

const APP = "http://localhost:5173";
const ADMIN = { email: "admin@example.test", password: "correct horse battery" };

const USER_TABLES = `
  create schema city;
  create table city.parks (id integer primary key, name text, geom geometry(Point, 4326));
  insert into city.parks values (1, 'A', ST_SetSRID(ST_MakePoint(10, 50), 4326));
  create table city.roads (id integer primary key, geom geometry(LineString, 4326));
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

describe.skipIf(!adminUrl)("users, roles and invite links (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let auth: Auth;
  let users: UserService;
  let app: ReturnType<typeof createApp>;
  let adminCookie: string;
  let adminId: string;
  let adminRoleId: string;
  let viewerRoleId: string;
  let parks: Layer;
  let roads: Layer;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const jobs = createJobService(db, fakeQueue());
    auth = createAuth({ db, secret: "s".repeat(40), publicAppUrl: APP });
    users = createUserService(db, {
      publicAppUrl: APP,
      hashPassword: async (password) => (await auth.$context).password.hash(password),
    });
    const registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });
    // Always fresh: these tests are about the API, not the cache.
    const catalog = { current: () => loadCatalog(db) };
    app = createApp({
      serverRole: "all",
      pub: {
        catalog: { listening: true, current: async () => snapshotOf() },
        tokens,
        basemapStyles: { get: async () => undefined },
        ogcBaseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        glyphs: noBundledGlyphs,
        storage: fakeStorage(),
      },
      ogc: {
        catalog: { layerBySlug: async () => undefined, current: async () => snapshotOf() },
        tiles: liveTileService(createLiveTileEngine(db)),
        tokens,
        baseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        bundledFonts: [],
      },
      api: {
        authHandler: auth.handler,
        resolveUser: sessionResolver(auth, db),
        publicAppUrl: APP,
        registry,
        uploads: unusedService(),
        jobs,
        tokens,
        styles: unusedService(),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: createMapService(db),
        basemaps: unusedService(),
        apiKeys: createApiKeyService(db),
        users,
        roles: createRoleService(db),
        catalog,
      },
    });

    expect(await ensureFirstAdmin(auth, db, ADMIN)).toBe("created");
    const { rows } = await testDb.query(
      "karta_app",
      `select u.id, u.role_id, (select id from karta.roles where name = 'Viewer') as viewer
       from karta.users u`,
    );
    adminId = rows[0].id;
    adminRoleId = rows[0].role_id;
    viewerRoleId = rows[0].viewer;
    adminCookie = cookieOf(await signIn(ADMIN.email, ADMIN.password));
    parks = await registry.registerTable({ schema: "city", table: "parks", title: "Parks" });
    roads = await registry.registerTable({ schema: "city", table: "roads", title: "Roads" });
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const signIn = (email: string, password: string) =>
    app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify({ email, password }),
    });
  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const call = (cookie: string | undefined, method: string, path: string, body?: unknown) =>
    app.request(`/api${path}`, {
      method,
      headers: {
        origin: APP,
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const asAdmin = (method: string, path: string, body?: unknown) =>
    call(adminCookie, method, path, body);
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
  const json = async (res: Response): Promise<any> => res.json();
  const tokenOf = (link: LinkJson) => link.url.split("/").at(-1) ?? "";
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => "no error",
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return `${e.status} ${e.code}`;
      },
    );

  /** Creates a user through the API and sets their password through the invite link. */
  async function invite(name: string, email: string, roleId = viewerRoleId) {
    const res = await asAdmin("POST", "/users", { name, email, roleId });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { user: UserJson; link: LinkJson };
    const password = `${name} password long`;
    const set = await call(undefined, "POST", `/invitations/${tokenOf(body.link)}`, { password });
    expect(set.status).toBe(204);
    return { user: body.user, password, cookie: cookieOf(await signIn(email, password)) };
  }

  describe("invite links", () => {
    it("runs end to end: create, read, set a password, sign in; a link works once", async () => {
      const res = await asAdmin("POST", "/users", {
        name: " Bea ",
        email: "  Bea@Example.TEST ",
        roleId: viewerRoleId,
      });
      expect(res.status).toBe(201);
      const created = await json(res);
      expectDocumented("createUser", 201, created);
      const { user, link } = created;
      expect(user).toMatchObject({
        name: "Bea",
        email: "bea@example.test",
        roleId: viewerRoleId,
        roleName: "Viewer",
        isAdmin: false,
        status: "active",
        hasPassword: false,
        invitePending: true,
      });
      expect(link.kind).toBe("invite");
      expect(link.url).toMatch(new RegExp(`^${APP}/invite/[A-Za-z0-9_-]{43}$`));
      const days = (new Date(link.expiresAt).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThanOrEqual(7);
      // Only the hash is stored.
      const token = tokenOf(link);
      const stored = await testDb.query("karta_app", "select token_hash from karta.invitations");
      expect(stored.rows.map((r) => r.token_hash)).not.toContain(token);

      const info = await call(undefined, "GET", `/invitations/${token}`);
      expect(info.status).toBe(200);
      const infoBody = await json(info);
      expectDocumented("getInvitation", 200, infoBody);
      expect(infoBody).toMatchObject({
        kind: "invite",
        name: "Bea",
        email: "bea@example.test",
      });

      const short = await call(undefined, "POST", `/invitations/${token}`, { password: "short" });
      expect(short.status).toBe(400);
      const tooLong = { password: "x".repeat(129) };
      expect((await call(undefined, "POST", `/invitations/${token}`, tooLong)).status).toBe(400);
      const password = { password: "bea's long password" };
      expect((await call(undefined, "POST", `/invitations/${token}`, password)).status).toBe(204);
      expect((await signIn("bea@example.test", password.password)).status).toBe(200);

      // Used: the same 404 as an unknown link.
      for (const t of [token, "unknown"]) {
        const again = await call(undefined, "GET", `/invitations/${t}`);
        expect(again.status).toBe(404);
        expect((await json(again)).error).toBe("invalid_link");
        const reuse = await call(undefined, "POST", `/invitations/${t}`, password);
        expect(reuse.status).toBe(404);
      }
      const list = await json(await asAdmin("GET", "/users"));
      expect(list.users.find((u: UserJson) => u.id === user.id)).toMatchObject({
        hasPassword: true,
        invitePending: false,
      });
    });

    it("refuses an expired link and a disabled user's link", async () => {
      const { link, user } = await json(
        await asAdmin("POST", "/users", {
          name: "Cy",
          email: "cy@example.test",
          roleId: viewerRoleId,
        }),
      );
      await testDb.query(
        "karta_app",
        "update karta.invitations set expires_at = now() - interval '1 second' where user_id = $1",
        [user.id],
      );
      const pw = { password: "cy's long password" };
      expect((await call(undefined, "GET", `/invitations/${tokenOf(link)}`)).status).toBe(404);
      expect((await call(undefined, "POST", `/invitations/${tokenOf(link)}`, pw)).status).toBe(404);

      const fresh = await json(await asAdmin("POST", `/users/${user.id}/link`));
      expectDocumented("createUserLink", 200, fresh);
      expect(fresh.link.kind).toBe("invite");
      await asAdmin("PATCH", `/users/${user.id}`, { status: "disabled" });
      expect((await call(undefined, "GET", `/invitations/${tokenOf(fresh.link)}`)).status).toBe(
        404,
      );
      expect(
        (await call(undefined, "POST", `/invitations/${tokenOf(fresh.link)}`, pw)).status,
      ).toBe(404);
      const refused = await asAdmin("POST", `/users/${user.id}/link`);
      expect(refused.status).toBe(409);
      expect((await json(refused)).error).toBe("user_disabled");
    });

    it("makes a reset link for a user with a password; it signs them out everywhere", async () => {
      const dee = await invite("Dee", "dee@example.test");
      expect((await call(dee.cookie, "GET", "/me")).status).toBe(200);
      const first = await json(await asAdmin("POST", `/users/${dee.user.id}/link`));
      const second = await json(await asAdmin("POST", `/users/${dee.user.id}/link`));
      expect(second.link.kind).toBe("reset");
      expect(second.link.url).toMatch(new RegExp(`^${APP}/reset-password/`));
      const hours = (new Date(second.link.expiresAt).getTime() - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(23.9);
      expect(hours).toBeLessThanOrEqual(24);
      // The earlier unused link stopped working.
      expect((await call(undefined, "GET", `/invitations/${tokenOf(first.link)}`)).status).toBe(
        404,
      );
      const pw = { password: "dee's new long password" };
      const reset = await call(undefined, "POST", `/invitations/${tokenOf(second.link)}`, pw);
      expect(reset.status).toBe(204);
      expect((await call(dee.cookie, "GET", "/me")).status).toBe(401);
      expect((await signIn("dee@example.test", dee.password)).status).toBe(401);
      expect((await signIn("dee@example.test", pw.password)).status).toBe(200);
    });
  });

  describe("users", () => {
    it("refuses a taken email, an unknown role, and a bad body", async () => {
      const taken = await asAdmin("POST", "/users", {
        name: "Again",
        email: "BEA@example.test",
        roleId: viewerRoleId,
      });
      expect(taken.status).toBe(409);
      expect((await json(taken)).error).toBe("email_taken");
      const role = await asAdmin("POST", "/users", {
        name: "X",
        email: "x@example.test",
        roleId: "00000000-0000-4000-8000-000000000000",
      });
      expect(role.status).toBe(422);
      expect((await json(role)).error).toBe("role_not_found");
      const bad = await asAdmin("POST", "/users", {
        name: "X",
        email: "nope",
        roleId: viewerRoleId,
      });
      expect((await json(bad)).error).toBe("invalid_body");
    });

    it("lists users by name, for admins only", async () => {
      const listed = await json(await asAdmin("GET", "/users"));
      expectDocumented("listUsers", 200, listed);
      const { users: list } = listed;
      const names = list.map((u: UserJson) => u.name);
      expect(names).toEqual([...names].sort());
      expect(list.find((u: UserJson) => u.id === adminId)).toMatchObject({
        isAdmin: true,
        hasPassword: true,
        invitePending: false,
      });
      const eve = await invite("Eve", "eve@example.test");
      expect((await call(eve.cookie, "GET", "/users")).status).toBe(403);
      expect((await call(eve.cookie, "GET", "/roles")).status).toBe(403);
      const other = await call(eve.cookie, "PATCH", `/users/${adminId}`, { name: "x" });
      expect(other.status).toBe(403);
    });

    it("ends a user's sessions when disabling them; enabling lets them sign in again", async () => {
      const fay = await invite("Fay", "fay@example.test");
      expect((await call(fay.cookie, "GET", "/me")).status).toBe(200);
      const res = await asAdmin("PATCH", `/users/${fay.user.id}`, { status: "disabled" });
      const disabled = await json(res);
      expectDocumented("updateUser", 200, disabled);
      expect(disabled.user.status).toBe("disabled");
      const { rows } = await testDb.query(
        "karta_app",
        "select count(*)::int as n from karta.sessions where user_id = $1",
        [fay.user.id],
      );
      expect(rows[0].n).toBe(0);
      expect((await call(fay.cookie, "GET", "/me")).status).toBe(401);
      expect((await signIn("fay@example.test", fay.password)).status).toBe(401);
      await asAdmin("PATCH", `/users/${fay.user.id}`, { status: "active" });
      expect((await signIn("fay@example.test", fay.password)).status).toBe(200);
    });

    it("lets an admin rename themselves, never disable, demote or delete themselves", async () => {
      const renamed = await asAdmin("PATCH", `/users/${adminId}`, { name: "Ada" });
      expect((await json(renamed)).user.name).toBe("Ada");
      for (const [method, body] of [
        ["PATCH", { status: "disabled" }],
        ["PATCH", { roleId: viewerRoleId }],
        ["DELETE", undefined],
      ] as const) {
        const res = await asAdmin(method, `/users/${adminId}`, body);
        expect(res.status).toBe(409);
        expect((await json(res)).error).toBe("cannot_change_self");
      }
      // Its own role again is no change.
      expect((await asAdmin("PATCH", `/users/${adminId}`, { roleId: adminRoleId })).status).toBe(
        200,
      );
    });

    it("never leaves no active admin, even when two demotions race", async () => {
      const gus = await invite("Gus", "gus@example.test", adminRoleId);
      // Each admin demotes the other at the same time: exactly one wins.
      const results = await Promise.all([
        failure(users.update(gus.user.id, { roleId: viewerRoleId }, adminId)),
        failure(users.update(adminId, { status: "disabled" }, gus.user.id)),
      ]);
      expect(results.sort()).toEqual(["409 last_admin", "no error"]);
      const { rows } = await testDb.query(
        "karta_app",
        `select count(*)::int as n from karta.users u join karta.roles r on r.id = u.role_id
         where r.is_admin and u.status = 'active'`,
      );
      expect(rows[0].n).toBe(1);
      // Back as before: the first admin active, Gus deleted.
      await testDb.query("karta_app", "update karta.users set status = 'active' where id = $1", [
        adminId,
      ]);
      // Disabling the first admin, if that won, ended its session.
      adminCookie = cookieOf(await signIn(ADMIN.email, ADMIN.password));
      await users.remove(gus.user.id, adminId);
      expect(await failure(users.remove(adminId, gus.user.id))).toBe("409 last_admin");
      expect(await failure(users.update(adminId, { roleId: viewerRoleId }, "x"))).toBe(
        "409 last_admin",
      );
    });

    it("deletes a user; their maps stay, without an owner", async () => {
      const hal = await invite("Hal", "hal@example.test");
      const map = await json(await call(hal.cookie, "POST", "/maps", { title: "Hal's" }));
      expect(map.map).toMatchObject({ owner: { id: hal.user.id, name: "Hal" }, canEdit: true });
      expect(map.map).not.toHaveProperty("ownerId");
      expect((await asAdmin("DELETE", `/users/${hal.user.id}`)).status).toBe(204);
      const after = await json(await asAdmin("GET", `/maps/${map.map.id}`));
      expect(after.map).toMatchObject({ owner: null, canEdit: true });
      expect((await asAdmin("DELETE", `/users/${hal.user.id}`)).status).toBe(404);
    });
  });

  describe("account", () => {
    it("lets a non-admin rename themselves and change their password through better-auth", async () => {
      const ida = await invite("Ida", "ida@example.test");
      const renamed = await call(ida.cookie, "PATCH", "/me", { name: " Ida B " });
      expect(renamed.status).toBe(200);
      const renamedBody = await json(renamed);
      expectDocumented("updateMe", 200, renamedBody);
      expect(renamedBody.user).toMatchObject({ name: "Ida B", isAdmin: false });
      const me = await json(await call(ida.cookie, "GET", "/me"));
      expectDocumented("getMe", 200, me);
      expect(me.user.name).toBe("Ida B");
      expect((await call(ida.cookie, "PATCH", "/me", { name: "" })).status).toBe(400);
      expect((await call(ida.cookie, "PATCH", "/me", { email: "x@y.z" })).status).toBe(400);

      const changed = await app.request("/api/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, cookie: ida.cookie },
        body: JSON.stringify({
          currentPassword: ida.password,
          newPassword: "ida's new long password",
          revokeOtherSessions: true,
        }),
      });
      expect(changed.status).toBe(200);
      expect((await signIn("ida@example.test", ida.password)).status).toBe(401);
      expect((await signIn("ida@example.test", "ida's new long password")).status).toBe(200);
    });
  });

  describe("roles", () => {
    it("creates, lists, renames and deletes roles", async () => {
      const created = await asAdmin("POST", "/roles", { name: "  Field team " });
      expect(created.status).toBe(201);
      const createdRole = await json(created);
      expectDocumented("createRole", 201, createdRole);
      const role = createdRole.role;
      expect(role).toMatchObject({
        name: "Field team",
        isAdmin: false,
        userCount: 0,
        permissionCount: 0,
      });
      const taken = await asAdmin("POST", "/roles", { name: "field TEAM" });
      expect(taken.status).toBe(409);
      expect((await json(taken)).error).toBe("role_name_taken");
      expect((await asAdmin("POST", "/roles", { name: "x".repeat(61) })).status).toBe(400);
      const ops = await json(await asAdmin("POST", "/roles", { name: "Ops", isAdmin: true }));
      expect(ops.role.isAdmin).toBe(true);

      const roleList = await json(await asAdmin("GET", "/roles"));
      expectDocumented("listRoles", 200, roleList);
      const { roles } = roleList;
      // Admin roles first, then by name.
      expect(roles.map((r: { name: string }) => r.name)).toEqual([
        "Admin",
        "Ops",
        "Field team",
        "Viewer",
      ]);
      expect(roles.find((r: { name: string }) => r.name === "Admin").userCount).toBe(1);

      const flag = await asAdmin("PATCH", `/roles/${role.id}`, { name: "F", isAdmin: true });
      expect((await json(flag)).error).toBe("invalid_body");
      const renamed = await json(await asAdmin("PATCH", `/roles/${role.id}`, { name: "Field" }));
      expectDocumented("renameRole", 200, renamed);
      expect(renamed.role.name).toBe("Field");
      const clash = await asAdmin("PATCH", `/roles/${role.id}`, { name: "viewer" });
      expect(clash.status).toBe(409);

      expect((await asAdmin("DELETE", `/roles/${viewerRoleId}`)).status).toBe(409);
      expect((await json(await asAdmin("DELETE", `/roles/${viewerRoleId}`))).error).toBe(
        "role_in_use",
      );
      expect((await asAdmin("DELETE", `/roles/${role.id}`)).status).toBe(204);
      expect((await asAdmin("DELETE", `/roles/${ops.role.id}`)).status).toBe(204);
      expect((await asAdmin("DELETE", `/roles/${role.id}`)).status).toBe(404);
    });

    it("lists a role's permissions, with the row rule in words", async () => {
      await testDb.query(
        "karta_app",
        `insert into karta.permissions (role_id, layer_id, action, row_filter) values
         ($1, $2, 'read', '{"attr": "name", "op": "eq", "value": "A"}'),
         ($1, $3, 'read', null)`,
        [viewerRoleId, parks.id, roads.id],
      );
      const res = await asAdmin("GET", `/roles/${viewerRoleId}/permissions`);
      expect(res.status).toBe(200);
      const permissionList = await json(res);
      expectDocumented("listRolePermissions", 200, permissionList);
      const { permissions } = permissionList;
      expect(permissions).toMatchObject([
        {
          roleId: viewerRoleId,
          roleName: "Viewer",
          layerId: parks.id,
          layerSlug: parks.slug,
          layerTitle: "Parks",
          action: "read",
          rowFilter: { attr: "name", op: "eq", value: "A" },
          rowFilterText: expect.stringContaining("name"),
        },
        { layerId: roads.id, rowFilter: null, rowFilterText: null },
      ]);
      await testDb.query("karta_app", "delete from karta.permissions");
      expect((await asAdmin("GET", "/roles/nope/permissions")).status).toBe(404);
    });
  });

  describe("non-admin maps and keys (D-085)", () => {
    it("makes a private map only from layers the role reads", async () => {
      const jo = await invite("Jo", "jo@example.test");
      const refused = await call(jo.cookie, "POST", "/maps", {
        title: "Mine",
        layerIds: [parks.id, roads.id],
      });
      // An unreadable layer answers as a missing one does (D-113).
      expect(refused.status).toBe(422);
      expect(await json(refused)).toEqual({
        error: "layer_not_found",
        message: `No layer with id ${parks.id}.`,
      });
      const missingId = "00000000-0000-4000-8000-000000000000";
      const missing = await call(jo.cookie, "POST", "/maps", {
        title: "Mine",
        layerIds: [missingId],
      });
      expect(missing.status).toBe(422);
      expect(await json(missing)).toEqual({
        error: "layer_not_found",
        message: `No layer with id ${missingId}.`,
      });

      await testDb.query(
        "karta_app",
        "insert into karta.permissions (role_id, layer_id, action) values ($1, $2, 'read')",
        [viewerRoleId, parks.id],
      );
      const created = await call(jo.cookie, "POST", "/maps", {
        title: "Mine",
        layerIds: [parks.id],
      });
      expect(created.status).toBe(201);
      const createdMap = await json(created);
      expectDocumented("createMap", 201, createdMap);
      const map = createdMap.map;
      expect(map).toMatchObject({
        visibility: "private",
        owner: { id: jo.user.id },
        canEdit: true,
      });

      // Adding an unreadable layer in a save is refused too.
      const save = (layerIds: string[]) =>
        call(jo.cookie, "PUT", `/maps/${map.id}`, {
          ...map,
          layers: layerIds.map((layerId) => ({
            layerId,
            styleId: null,
            visible: true,
            opacity: 1,
          })),
        });
      const added = await save([parks.id, roads.id]);
      expect(added.status).toBe(422);
      expect(await json(added)).toEqual({
        error: "layer_not_found",
        message: `No layer with id ${roads.id}.`,
      });
      const saved = await save([parks.id]);
      expect(saved.status).toBe(200);
      expectDocumented("saveMap", 200, await json(saved));

      // Sharing stays with admins.
      const share = await call(jo.cookie, "POST", `/maps/${map.id}/visibility`, {
        visibility: "public",
      });
      expect(share.status).toBe(403);
      expect((await call(jo.cookie, "POST", `/maps/${map.id}/keys`, { name: "k" })).status).toBe(
        403,
      );
      await testDb.query("karta_app", "delete from karta.permissions");
    });

    it("reads own and public maps; edits only own private ones", async () => {
      const kim = await invite("Kim", "kim@example.test");
      const lou = await invite("Lou", "lou@example.test");
      const mine = (await json(await call(kim.cookie, "POST", "/maps", { title: "Kim's" }))).map;
      const theirs = (await json(await call(lou.cookie, "POST", "/maps", { title: "Lou's" }))).map;
      const shared = (await json(await asAdmin("POST", "/maps", { title: "Shared" }))).map;
      const sharing = await asAdmin("POST", `/maps/${shared.id}/visibility`, {
        visibility: "public",
      });
      expectDocumented("setMapVisibility", 200, await json(sharing));

      const mapList = await json(await call(kim.cookie, "GET", "/maps"));
      expectDocumented("listMaps", 200, mapList);
      const listed = mapList.maps;
      const ids = listed.map((m: { id: string }) => m.id);
      expect(ids).toContain(mine.id);
      expect(ids).toContain(shared.id);
      expect(ids).not.toContain(theirs.id);
      expect(listed.find((m: { id: string }) => m.id === shared.id).canEdit).toBe(false);

      expect((await call(kim.cookie, "GET", `/maps/${theirs.id}`)).status).toBe(404);
      expect((await call(kim.cookie, "PATCH", `/maps/${theirs.id}`, { title: "x" })).status).toBe(
        404,
      );
      expect((await call(kim.cookie, "DELETE", `/maps/${theirs.id}`)).status).toBe(404);
      const onPublic = await call(kim.cookie, "PATCH", `/maps/${shared.id}`, { title: "x" });
      expect(onPublic.status).toBe(403);
      expect((await json(onPublic)).error).toBe("admin_required");

      const patched = await call(kim.cookie, "PATCH", `/maps/${mine.id}`, { title: "K" });
      expect(patched.status).toBe(200);
      expectDocumented("updateMap", 200, await json(patched));
      const copy = await call(kim.cookie, "POST", `/maps/${shared.id}/duplicate`);
      expect(copy.status).toBe(201);
      const copied = await json(copy);
      expectDocumented("duplicateMap", 201, copied);
      expect(copied.map).toMatchObject({ owner: { id: kim.user.id }, visibility: "private" });
      expect((await call(kim.cookie, "DELETE", `/maps/${mine.id}`)).status).toBe(204);
      // Admins see and edit every map.
      const read = await asAdmin("GET", `/maps/${theirs.id}`);
      expect(read.status).toBe(200);
      expectDocumented("getMap", 200, await json(read));
    });

    it("leaves a map with an active map key to admins (D-113)", async () => {
      const pat = await invite("Pat", "pat@example.test");
      const made = (await json(await call(pat.cookie, "POST", "/maps", { title: "Pat's" }))).map;
      const patch = (title: string) => call(pat.cookie, "PATCH", `/maps/${made.id}`, { title });
      const canEdit = async () =>
        (await json(await call(pat.cookie, "GET", `/maps/${made.id}`))).map.canEdit;

      // Before any key: the owner edits.
      expect((await patch("Before")).status).toBe(200);
      expect(await canEdit()).toBe(true);

      // While a key is active: only admins.
      const keyRes = await asAdmin("POST", `/maps/${made.id}/keys`, { name: "embed" });
      expect(keyRes.status).toBe(201);
      const key = (await json(keyRes)).key;
      const refused = await patch("During");
      expect(refused.status).toBe(403);
      expect(await json(refused)).toEqual({
        error: "admin_required",
        message: "Only admins change this map: an admin made a map key for this map.",
      });
      expect(await canEdit()).toBe(false);
      const listed = (await json(await call(pat.cookie, "GET", "/maps"))).maps.find(
        (m: { id: string }) => m.id === made.id,
      );
      expect(listed).toMatchObject({ activeKeyCount: 1, canEdit: false });
      const current = (await json(await call(pat.cookie, "GET", `/maps/${made.id}`))).map;
      const saveRes = await call(pat.cookie, "PUT", `/maps/${made.id}`, current);
      expect(saveRes.status).toBe(403);
      expect((await json(saveRes)).error).toBe("admin_required");
      expect((await call(pat.cookie, "DELETE", `/maps/${made.id}`)).status).toBe(403);
      // A copy is the caller's own new map, with no key: allowed.
      expect((await call(pat.cookie, "POST", `/maps/${made.id}/duplicate`)).status).toBe(201);
      // An admin always edits it.
      const byAdmin = await asAdmin("PATCH", `/maps/${made.id}`, { title: "Admin" });
      expect(byAdmin.status).toBe(200);
      expect((await json(byAdmin)).map.canEdit).toBe(true);

      // Revoked: the owner edits again.
      expect((await asAdmin("POST", `/api-keys/${key.id}/revoke`)).status).toBe(200);
      expect((await patch("After revoke")).status).toBe(200);
      expect(await canEdit()).toBe(true);

      // Expired: likewise.
      const second = (await json(await asAdmin("POST", `/maps/${made.id}/keys`, { name: "k2" })))
        .key;
      expect((await patch("Blocked")).status).toBe(403);
      await testDb.query(
        "karta_app",
        "update karta.api_keys set expires_at = now() - interval '1 minute' where id = $1",
        [second.id],
      );
      expect((await patch("After expiry")).status).toBe(200);
      expect(await canEdit()).toBe(true);
      // Its keys go with it; the key list of the next test stays its own.
      expect((await asAdmin("DELETE", `/maps/${made.id}`)).status).toBe(204);
    });

    it("lists, makes and revokes only one's own personal keys", async () => {
      const max = await invite("Max", "max@example.test");
      const ned = await invite("Ned", "ned@example.test");
      const made = await call(max.cookie, "POST", "/api-keys", { name: "QGIS" });
      expect(made.status).toBe(201);
      const key = (await json(made)).key;
      expect(key).toMatchObject({ kind: "personal", userName: "Max" });
      await asAdmin("POST", "/api-keys", { name: "Admin's" });

      const own = (await json(await call(max.cookie, "GET", "/api-keys"))).keys;
      expect(own.map((k: { id: string }) => k.id)).toEqual([key.id]);
      expect((await json(await call(ned.cookie, "GET", "/api-keys"))).keys).toEqual([]);
      const all = (await json(await asAdmin("GET", "/api-keys"))).keys;
      expect(all.map((k: { userName: string }) => k.userName).sort()).toEqual(["Ada", "Max"]);

      expect((await call(ned.cookie, "POST", `/api-keys/${key.id}/revoke`)).status).toBe(404);
      const revoked = await call(max.cookie, "POST", `/api-keys/${key.id}/revoke`);
      expect((await json(revoked)).key.status).toBe("revoked");
    });
  });

  describe("email (D-120)", () => {
    /** A mailer that records, or fails while `failing` is set. */
    const sent: MailMessage[] = [];
    let failing: string | undefined;
    const mailer: Mailer = {
      async send(message) {
        if (failing) throw new Error(failing);
        sent.push(message);
      },
    };
    let mailing: UserService;
    beforeAll(() => {
      mailing = createUserService(db, {
        publicAppUrl: APP,
        hashPassword: async (password) => (await auth.$context).password.hash(password),
        mailer,
      });
    });
    const last = () => sent.at(-1) as MailMessage;
    const linkIsUsable = async (link: LinkJson) =>
      (await call(undefined, "GET", `/invitations/${tokenOf(link)}`)).status === 200;

    it("off: links come back with delivery null, and forgot password is 404", async () => {
      const created = await json(
        await asAdmin("POST", "/users", {
          name: "Mail Eve",
          email: "mail-eve@example.test",
          roleId: viewerRoleId,
        }),
      );
      expectDocumented("createUser", 201, created);
      expect(created.delivery).toBeNull();
      const link = await json(await asAdmin("POST", `/users/${created.user.id}/link`));
      expect(link.delivery).toBeNull();
      const forgot = await call(undefined, "POST", "/password-resets", {
        email: "mail-eve@example.test",
      });
      expect(forgot.status).toBe(404);
      expect((await json(forgot)).error).toBe("email_off");
    });

    it("on: emails the invite and the reset, and still returns the link", async () => {
      const { user, link, delivery } = await mailing.create(
        { name: "Mail Fay", email: "Mail-Fay@Example.test", roleId: viewerRoleId },
        adminId,
      );
      expect(delivery).toEqual({ status: "sent", to: "mail-fay@example.test" });
      expect(last().to).toBe("mail-fay@example.test");
      expect(last().subject).toBe("You're invited to Karta");
      expect(last().text).toContain(link.url);
      expect(last().text).toContain("invited you to Karta"); // The admin's name comes first.
      expect(await linkIsUsable(link)).toBe(true);

      // With a password, the next link is a reset.
      const pw = { password: "fay's long password" };
      expect((await call(undefined, "POST", `/invitations/${tokenOf(link)}`, pw)).status).toBe(204);
      const reset = await mailing.createLink(user.id, adminId);
      expect(reset.link.kind).toBe("reset");
      expect(reset.delivery).toEqual({ status: "sent", to: "mail-fay@example.test" });
      expect(last().subject).toBe("Reset your Karta password");
      expect(last().text).toContain(reset.link.url);
    });

    it("on, failing: the link is returned and works; the delivery says why", async () => {
      failing = "Connection timed out";
      try {
        const { user, link, delivery } = await mailing.create(
          { name: "Mail Gus", email: "mail-gus@example.test", roleId: viewerRoleId },
          adminId,
        );
        expect(delivery).toEqual({
          status: "failed",
          to: "mail-gus@example.test",
          error: "Connection timed out",
        });
        expect(await linkIsUsable(link)).toBe(true);
        const again = await mailing.createLink(user.id, adminId);
        expect(again.delivery?.status).toBe("failed");
        expect(await linkIsUsable(again.link)).toBe(true);
      } finally {
        failing = undefined;
      }
    });

    it("forgot password: a reset or an invite for an active user, nothing otherwise", async () => {
      const hal = await invite("Mail Hal", "mail-hal@example.test");
      const old = await json(await asAdmin("POST", `/users/${hal.user.id}/link`));
      const before = sent.length;

      // Known, active, with a password: a reset link; the earlier one stops working.
      expect(await mailing.requestPasswordReset("MAIL-HAL@example.test")).toEqual({
        status: "sent",
        to: "mail-hal@example.test",
      });
      expect(sent).toHaveLength(before + 1);
      expect(last().subject).toBe("Reset your Karta password");
      const url = last().text.match(/http\S+/)?.[0] ?? "";
      expect(url).toMatch(new RegExp(`^${APP}/reset-password/`));
      expect(await linkIsUsable(old.link)).toBe(false);
      const { rows } = await testDb.query(
        "karta_app",
        "select kind, created_by from karta.invitations where user_id = $1 and used_at is null",
        [hal.user.id],
      );
      expect(rows).toEqual([{ kind: "reset", created_by: null }]);
      // The link sets the password.
      const set = await call(undefined, "POST", `/invitations/${url.split("/").at(-1)}`, {
        password: "hal's brand new password",
      });
      expect(set.status).toBe(204);
      expect((await signIn("mail-hal@example.test", "hal's brand new password")).status).toBe(200);

      // Known, active, no password yet: an invite link.
      const ivy = await json(
        await asAdmin("POST", "/users", {
          name: "Mail Ivy",
          email: "mail-ivy@example.test",
          roleId: viewerRoleId,
        }),
      );
      await mailing.requestPasswordReset("mail-ivy@example.test");
      expect(last().to).toBe("mail-ivy@example.test");
      expect(last().subject).toBe("You're invited to Karta");
      expect(last().text).toMatch(new RegExp(`${APP}/invite/`));
      expect(await linkIsUsable(ivy.link)).toBe(false);

      // Unknown, and disabled: nothing.
      const count = sent.length;
      expect(await mailing.requestPasswordReset("nobody@example.test")).toBeNull();
      await asAdmin("PATCH", `/users/${ivy.user.id}`, { status: "disabled" });
      expect(await mailing.requestPasswordReset("mail-ivy@example.test")).toBeNull();
      expect(sent).toHaveLength(count);
    });
  });
});
