/**
 * Users, teams, invite links, accounts and non-admin maps and keys against
 * PostgreSQL (D-082, D-085, D-165), signed in through better-auth.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { createAuditService } from "../audit/service.js";
import { type Auth, createAuth } from "../auth/auth.js";
import { ensureFirstAdmin } from "../auth/bootstrap.js";
import { sessionResolver } from "../auth/guard.js";
import { MAX_TEAMS_PER_USER, type UserRole } from "../auth/roles.js";
import { loadCatalog } from "../catalog/cache.js";
import { parseServerRoles } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError, notAChoiceMessage } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { createApiKeyService } from "../keys/service.js";
import type { Mailer, MailMessage } from "../mail/mailer.js";
import { createMapService } from "../maps/service.js";
import { createLayerRegistry, type Layer } from "../registry/layers.js";
import { createTeamService } from "../teams/service.js";
import { noBundledGlyphs, snapshotOf, unusedService } from "../testing/catalog.js";
import { fakeQueue, fakeStorage } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addTeam, type TestTeam } from "../testing/people.js";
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

describe.skipIf(!adminUrl)("users, teams and invite links (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let auth: Auth;
  let users: UserService;
  let app: ReturnType<typeof createApp>;
  let adminCookie: string;
  let adminId: string;
  let readers: TestTeam;
  let parks: Layer;
  let roads: Layer;
  /** How often a password was hashed for a link: it is slow on purpose. */
  let hashes = 0;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const jobs = createJobService(db, fakeQueue());
    const audit = createAuditService(db);
    auth = createAuth({
      db,
      secret: "s".repeat(40),
      publicAppUrl: APP,
      onSignIn: (userId, path) => audit.recordSignIn(userId, path),
      onPasswordChange: (userId, path) => audit.recordPassword(userId, "change_password", path),
    });
    users = createUserService(db, {
      publicAppUrl: APP,
      audit: createAuditService(db),
      hashPassword: async (password) => {
        hashes += 1;
        return (await auth.$context).password.hash(password);
      },
    });
    const registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });
    // Always fresh: these tests are about the API, not the cache.
    const catalog = { current: () => loadCatalog(db) };
    app = createApp({
      serverRole: parseServerRoles("all"),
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
        teams: createTeamService(db),
        catalog,
        audit,
      },
    });

    expect(await ensureFirstAdmin(auth, db, ADMIN)).toBe("created");
    adminId = (await testDb.query("karta_app", "select id from karta.users")).rows[0].id;
    readers = await addTeam(testDb, "Readers");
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
  async function invite(
    name: string,
    email: string,
    role: UserRole = "viewer",
    teamIds = [readers.id],
  ) {
    const res = await asAdmin("POST", "/users", { name, email, role, teamIds });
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
        role: "viewer",
        teamIds: [readers.id],
      });
      expect(res.status).toBe(201);
      const created = await json(res);
      expectDocumented("createUser", 201, created);
      const { user, link } = created;
      expect(user).toMatchObject({
        name: "Bea",
        email: "bea@example.test",
        role: "viewer",
        teams: [readers],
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
          role: "viewer",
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

    it("looks at the link before the password, and hashes only for one that works", async () => {
      const { link } = await json(
        await asAdmin("POST", "/users", { name: "Una", email: "una@example.test", role: "viewer" }),
      );
      const path = `/invitations/${tokenOf(link)}`;
      const good = { password: "una's long password" };
      hashes = 0;
      // Whatever is sent with a link that doesn't work, the answer is the same.
      for (const body of [good, { password: "short" }, {}, undefined]) {
        const res = await call(undefined, "POST", "/invitations/unknown", body);
        expect(res.status).toBe(404);
        expect((await json(res)).error).toBe("invalid_link");
      }
      expect(await failure(users.acceptInvitation("unknown", good.password))).toBe(
        "404 invalid_link",
      );
      expect((await call(undefined, "POST", path, { password: "short" })).status).toBe(400);
      expect(hashes).toBe(0);
      // Of two uses at the same moment, one sets the password.
      const both = await Promise.all([1, 2].map(() => call(undefined, "POST", path, good)));
      expect(both.map((res) => res.status).sort()).toEqual([204, 404]);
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
        role: "viewer",
      });
      expect(taken.status).toBe(409);
      expect((await json(taken)).error).toBe("email_taken");
      const role = await asAdmin("POST", "/users", {
        name: "X",
        email: "x@example.test",
        role: "Foresters",
      });
      expect(role.status).toBe(400);
      expect((await json(role)).error).toBe("invalid_body");
      for (const id of ["00000000-0000-4000-8000-000000000000", "nope"]) {
        const team = await asAdmin("POST", "/users", {
          name: "X",
          email: "x@example.test",
          role: "viewer",
          teamIds: [readers.id, id],
        });
        expect(team.status).toBe(422);
        expect((await json(team)).error).toBe("team_not_found");
      }
      const bad = await asAdmin("POST", "/users", {
        name: "X",
        email: "nope",
        role: "viewer",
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
        role: "admin",
        teams: [],
        hasPassword: true,
        invitePending: false,
      });
      const eve = await invite("Eve", "eve@example.test");
      expect((await call(eve.cookie, "GET", "/users")).status).toBe(403);
      expect((await call(eve.cookie, "GET", "/teams")).status).toBe(403);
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
        ["PATCH", { role: "viewer" }],
        ["DELETE", undefined],
      ] as const) {
        for (const id of [adminId, adminId.toUpperCase()]) {
          const res = await asAdmin(method, `/users/${id}`, body);
          expect(res.status).toBe(409);
          expect((await json(res)).error).toBe("cannot_change_self");
        }
      }
      // Its own role again is no change.
      expect((await asAdmin("PATCH", `/users/${adminId}`, { role: "admin" })).status).toBe(200);
    });

    it("never leaves no active admin, even when two demotions race", async () => {
      const gus = await invite("Gus", "gus@example.test", "admin");
      // Each admin demotes the other at the same time: exactly one wins.
      const results = await Promise.all([
        failure(users.update(gus.user.id, { role: "viewer" }, adminId)),
        failure(users.update(adminId, { status: "disabled" }, gus.user.id)),
      ]);
      expect(results.sort()).toEqual(["409 last_admin", "no error"]);
      const { rows } = await testDb.query(
        "karta_app",
        "select count(*)::int as n from karta.users where role = 'admin' and status = 'active'",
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
      expect(await failure(users.update(adminId, { role: "viewer" }, "x"))).toBe("409 last_admin");
      // Nor by the same id in upper case.
      const upper = adminId.toUpperCase();
      expect(await failure(users.remove(upper, gus.user.id))).toBe("409 last_admin");
      expect(await failure(users.update(upper, { status: "disabled" }, "x"))).toBe(
        "409 last_admin",
      );
    });

    it("deletes a user; their maps stay, without an owner", async () => {
      const hal = await invite("Hal", "hal@example.test");
      const map = await json(await call(hal.cookie, "POST", "/maps", { title: "Hal's" }));
      expect(map.map).toMatchObject({ owner: { id: hal.user.id, name: "Hal" }, canEdit: true });
      expect(map.map).not.toHaveProperty("ownerId");
      expect((await asAdmin("DELETE", `/users/${hal.user.id}`)).status).toBe(200);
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
      expect(renamedBody.user).toMatchObject({
        name: "Ida B",
        role: "viewer",
        abilities: [],
        teams: [readers],
      });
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

  describe("a new password (D-223)", () => {
    const change = (cookie: string, from: string, to: string) =>
      app.request("/api/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, cookie },
        body: JSON.stringify({ currentPassword: from, newPassword: to }),
      });
    const newKey = async (cookie: string, access: "read" | "write") => {
      const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
      const res = await call(cookie, "POST", "/api-keys", { name: access, access, expiresAt });
      expect(res.status).toBe(201);
    };
    const working = async (id: string) =>
      (
        await testDb.query(
          "karta_app",
          "select access from karta.api_keys where user_id = $1 and revoked_at is null",
          [id],
        )
      ).rows.map((row) => row.access);
    const reset = async (token: string, password: string) => {
      await users.acceptInvitation(token, password);
      return undefined;
    };
    /** Waits until this many statements wait for a lock in the test database. */
    const waiting = (n: number) =>
      vi.waitFor(async () => {
        const { rows } = await testDb.query(
          "superuser",
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        );
        expect(rows[0].n).toBe(n);
      }, 4000);
    /** Holds someone's row while `begin` starts work that needs it, one after the other. */
    async function inOrder<T extends unknown[]>(
      id: string,
      begin: { [K in keyof T]: () => Promise<T[K]> },
    ): Promise<T> {
      const client = await db.$client.connect();
      const running: Promise<unknown>[] = [];
      try {
        await client.query("begin");
        await client.query("select 1 from karta.users where id = $1 for update", [id]);
        for (const [i, start] of begin.entries()) {
          running.push(start());
          await waiting(i + 1);
        }
        await client.query("commit");
      } finally {
        client.release();
      }
      return (await Promise.all(running)) as T;
    }

    it("ends the other sessions and the keys that write, whatever the client asks", async () => {
      const quin = await invite("Quin", "quin@example.test");
      const other = cookieOf(await signIn("quin@example.test", quin.password));
      await newKey(quin.cookie, "read");
      await newKey(quin.cookie, "write");
      expect((await change(quin.cookie, "not the password", "quin's new password")).status).toBe(
        400,
      );
      expect(await working(quin.user.id)).toHaveLength(2);
      expect((await call(other, "GET", "/me")).status).toBe(200);

      const changed = await change(quin.cookie, quin.password, "quin's new password");
      expect(changed.status).toBe(200);
      // This browser goes on, with a session of its own.
      expect((await call(cookieOf(changed), "GET", "/me")).status).toBe(200);
      expect((await call(other, "GET", "/me")).status).toBe(401);
      expect((await call(quin.cookie, "GET", "/me")).status).toBe(401);
      expect(await working(quin.user.id)).toEqual(["read"]);
      await testDb.query("karta_app", "delete from karta.api_keys where user_id = $1", [
        quin.user.id,
      ]);
    });

    it("is in the audit log, set by a link or changed, without the link", async () => {
      const perla = await invite("Perla", "perla@example.test");
      const changed = await change(perla.cookie, perla.password, "perla's new password");
      expect(changed.status).toBe(200);
      const { link } = await json(await asAdmin("POST", `/users/${perla.user.id}/link`));
      const again = { password: "perla's third password" };
      expect((await call(undefined, "POST", `/invitations/${tokenOf(link)}`, again)).status).toBe(
        204,
      );
      const { rows } = await testDb.query(
        "karta_app",
        `select action, actor_label, entity_type, title, method, route, status, details
         from karta.audit_events where actor_id = $1 and entity_id = $1::text order by at`,
        [perla.user.id],
      );
      const entry = {
        actor_label: "perla@example.test",
        entity_type: "user",
        title: "perla@example.test",
        method: "POST",
      };
      const link204 = { ...entry, route: "/api/invitations/:token", status: 204 };
      expect(rows).toEqual([
        { ...link204, action: "set_password", details: { via: "invite_link" } },
        {
          ...entry,
          action: "sign_in",
          route: "/api/auth/sign-in/email",
          status: 200,
          details: null,
        },
        {
          ...entry,
          action: "change_password",
          route: "/api/auth/change-password",
          status: 200,
          details: null,
        },
        { ...link204, action: "set_password", details: { via: "reset_link" } },
      ]);
    });

    it("leaves no session of a sign-in with the old one that a reset overtook", async () => {
      const luz = await invite("Luz", "luz@example.test");
      const { link } = await json(await asAdmin("POST", `/users/${luz.user.id}/link`));
      const [, late] = await inOrder<[undefined, Response]>(luz.user.id, [
        () => reset(tokenOf(link), "luz's new password"),
        async () => signIn("luz@example.test", luz.password),
      ]);
      expect((await call(cookieOf(late), "GET", "/me")).status).toBe(401);
      expect((await signIn("luz@example.test", "luz's new password")).status).toBe(200);
    });

    it("leaves no session of one that a change overtook, and no change that a reset did", async () => {
      const moe = await invite("Moe", "moe@example.test");
      const [changed, late] = await inOrder<[Response, Response]>(moe.user.id, [
        async () => change(moe.cookie, moe.password, "moe's new password"),
        async () => signIn("moe@example.test", moe.password),
      ]);
      expect(changed.status).toBe(200);
      expect((await call(cookieOf(changed), "GET", "/me")).status).toBe(200);
      expect((await call(cookieOf(late), "GET", "/me")).status).toBe(401);

      const { link } = await json(await asAdmin("POST", `/users/${moe.user.id}/link`));
      const [, refused] = await inOrder<[undefined, Response]>(moe.user.id, [
        () => reset(tokenOf(link), "moe's reset password"),
        async () => change(cookieOf(changed), "moe's new password", "someone else's password"),
      ]);
      expect(refused.status).toBe(400);
      expect((await signIn("moe@example.test", "moe's reset password")).status).toBe(200);
    });
  });

  describe("a user's teams (D-165)", () => {
    const patch = (id: string, body: unknown) => asAdmin("PATCH", `/users/${id}`, body);

    it("replaces the set, applies it to open sessions at once, and changes nothing else", async () => {
      const oak = await addTeam(testDb, "Oak");
      const ash = await addTeam(testDb, "ash");
      const pia = await invite("Pia", "pia@example.test", "editor", []);
      const teams = async () => (await json(await call(pia.cookie, "GET", "/me"))).user.teams;
      expect(await teams()).toEqual([]);
      const res = await json(await patch(pia.user.id, { teamIds: [oak.id, ash.id, oak.id] }));
      expectDocumented("updateUser", 200, res);
      expect(res.user).toMatchObject({ role: "editor", teams: [ash, oak], hasPassword: true });
      expect(await teams()).toEqual([ash, oak]);
      // Absent: left alone. A role change leaves teams alone too.
      await patch(pia.user.id, { role: "viewer" });
      expect(await teams()).toEqual([ash, oak]);
      await patch(pia.user.id, { teamIds: [oak.id] });
      expect(await teams()).toEqual([oak]);
      await patch(pia.user.id, { teamIds: [] });
      expect(await teams()).toEqual([]);
    });

    it("changes nothing when one id is wrong", async () => {
      const quy = await invite("Quy", "quy@example.test");
      const res = await patch(quy.user.id, {
        role: "admin",
        teamIds: ["00000000-0000-4000-8000-000000000000"],
      });
      expect(res.status).toBe(422);
      expect((await json(res)).error).toBe("team_not_found");
      const me = (await json(await call(quy.cookie, "GET", "/me"))).user;
      expect(me).toMatchObject({ role: "viewer", teams: [readers] });
    });

    it(`refuses more than ${MAX_TEAMS_PER_USER}, also when two additions race`, async () => {
      const many: TestTeam[] = [];
      for (let i = 0; i <= MAX_TEAMS_PER_USER; i++) many.push(await addTeam(testDb, `Many ${i}`));
      const ids = many.map((t) => t.id);
      const ria = await invite("Ria", "ria@example.test", "viewer", []);
      const over = await patch(ria.user.id, { teamIds: ids });
      expect(over.status).toBe(422);
      expect((await json(over)).error).toBe("too_many_teams");
      const almost = ids.slice(0, MAX_TEAMS_PER_USER - 1);
      expect((await patch(ria.user.id, { teamIds: almost })).status).toBe(200);
      const add = (id?: string) => asAdmin("PUT", `/teams/${id}/members/${ria.user.id}`);
      const raced = await Promise.all(ids.slice(-2).map(add));
      expect(raced.map((r) => r.status).sort()).toEqual([200, 422]);
      // One already in is no addition.
      expect((await add(ids[0])).status).toBe(200);
      await testDb.query("karta_app", "delete from karta.teams where name like 'Many %'");
    });
  });

  describe("two changes at once", () => {
    it("never deadlocks adding someone while an admin or that person is changed", async () => {
      const teams = createTeamService(db);
      const users = createUserService(db, {
        publicAppUrl: APP,
        audit: createAuditService(db),
        hashPassword: async (password) => password,
      });
      const crews = [await addTeam(testDb, "Race A"), await addTeam(testDb, "Race B")];
      const other = await invite("Zed", "zed@example.test", "admin", []);
      const [a, b] = [adminId, other.user.id];
      const [one, two] = crews.map((t) => t.id) as [string, string];
      for (let i = 0; i < 25; i++) {
        // Each admin adds the other: the rows are taken in one order, whoever starts.
        await Promise.all([teams.addMember(one, a, b), teams.addMember(one, b, a)]);
        await Promise.all([
          teams.addMember(two, a, b),
          users.update(b, { name: `Zed ${i}`, teamIds: [one, two] }, a),
          users.update(a, { teamIds: [one] }, b),
        ]);
        await Promise.all([
          teams.removeMember(one, a),
          teams.removeMember(two, a),
          users.update(b, { teamIds: [] }, a),
        ]);
      }
      await testDb.query("karta_app", "delete from karta.teams where name like 'Race %'");
      expect((await asAdmin("DELETE", `/users/${b}`)).status).toBe(200);
    });
  });

  describe("teams", () => {
    it("has one name per team regardless of case, in the database too", async () => {
      const team = await addTeam(testDb, "Case");
      await expect(addTeam(testDb, "CASE")).rejects.toMatchObject({ code: "23505" });
      // Its own name, or the same in another case, is no clash.
      for (const name of ["Case", "case"]) {
        const res = await asAdmin("PATCH", `/teams/${team.id}`, { name, description: "Same" });
        expect(res.status).toBe(200);
      }
      const raced = await Promise.all(
        ["Twin", "TWIN", "twin"].map((name) => asAdmin("POST", "/teams", { name })),
      );
      expect(raced.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      await testDb.query(
        "karta_app",
        "delete from karta.teams where lower(name) in ('case', 'twin')",
      );
    });

    it("creates, lists, changes and deletes teams", async () => {
      await testDb.query("karta_app", "delete from karta.teams where name <> 'Readers'");
      const created = await asAdmin("POST", "/teams", { name: "  Field team ", description: " " });
      expect(created.status).toBe(201);
      const createdTeam = await json(created);
      expectDocumented("createTeam", 201, createdTeam);
      const team = createdTeam.team;
      expect(team).toMatchObject({
        name: "Field team",
        description: null,
        memberCount: 0,
        layerCount: 0,
        mapCount: 0,
      });
      const taken = await asAdmin("POST", "/teams", { name: "field TEAM" });
      expect(taken.status).toBe(409);
      expect((await json(taken)).error).toBe("team_name_taken");
      expect((await asAdmin("POST", "/teams", { name: "x".repeat(61) })).status).toBe(400);
      expect((await asAdmin("POST", "/teams", { name: "X", isAdmin: true })).status).toBe(400);
      const teamList = await json(await asAdmin("GET", "/teams"));
      expectDocumented("listTeams", 200, teamList);
      expect(teamList.teams.map((t: { name: string }) => t.name)).toEqual([
        "Field team",
        "Readers",
      ]);
      expect(teamList.teams[1].memberCount).toBeGreaterThan(0);

      const changed = await json(
        await asAdmin("PATCH", `/teams/${team.id}`, { name: "Field", description: "Outdoors" }),
      );
      expectDocumented("updateTeam", 200, changed);
      expect(changed.team).toMatchObject({ name: "Field", description: "Outdoors" });
      const kept = await json(await asAdmin("PATCH", `/teams/${team.id}`, { description: null }));
      expect(kept.team).toMatchObject({ name: "Field", description: null });
      expect((await asAdmin("PATCH", `/teams/${team.id}`, { name: "readers" })).status).toBe(409);

      expect((await asAdmin("DELETE", `/teams/${team.id}`)).status).toBe(204);
      for (const id of [team.id, "nope"]) {
        for (const method of ["GET", "DELETE"]) {
          expect((await asAdmin(method, `/teams/${id}`)).status).toBe(404);
        }
        expect((await asAdmin("PATCH", `/teams/${id}`, { name: "Y" })).status).toBe(404);
      }
      expect((await asAdmin("GET", "/roles")).status).toBe(404);
    });

    it("adds and removes members, once each, for admins only", async () => {
      const team = await addTeam(testDb, "Crew");
      const sam = await invite("Sam", "sam@example.test", "viewer", []);
      const member = `/teams/${team.id}/members/${sam.user.id}`;
      expect((await call(sam.cookie, "PUT", member)).status).toBe(403);
      const added = await asAdmin("PUT", member);
      expect(added.status).toBe(200);
      const body = await json(added);
      expectDocumented("addTeamMember", 200, body);
      expect(body.member).toEqual({
        id: sam.user.id,
        name: "Sam",
        email: "sam@example.test",
        role: "viewer",
        status: "active",
      });
      expect((await asAdmin("PUT", member)).status).toBe(200);
      const detail = await json(await asAdmin("GET", `/teams/${team.id}`));
      expectDocumented("getTeam", 200, detail);
      expect(detail.team).toMatchObject({ memberCount: 1, members: [body.member], maps: [] });
      expect((await call(sam.cookie, "GET", `/teams/${team.id}`)).status).toBe(403);
      expect((await call(sam.cookie, "DELETE", member)).status).toBe(403);
      expect((await asAdmin("DELETE", member)).status).toBe(204);
      expect((await asAdmin("DELETE", member)).status).toBe(204);
      const unknown = "00000000-0000-4000-8000-000000000000";
      const refused = async (path: string) => (await json(await asAdmin("PUT", path))).error;
      expect(await refused(`/teams/${team.id}/members/${unknown}`)).toBe("user_not_found");
      expect(await refused(`/teams/${unknown}/members/${sam.user.id}`)).toBe("team_not_found");
    });

    it("deletes a team with members: its access and shares go, never a layer, map or person", async () => {
      const team = await addTeam(testDb, "Doomed");
      const tia = await invite("Tia", "tia@example.test", "viewer", [team.id, readers.id]);
      const map = (await json(await asAdmin("POST", "/maps", { title: "Doomed map" }))).map;
      await testDb.query(
        "karta_app",
        "insert into karta.permissions (team_id, layer_id, action) values ($1, $2, 'read')",
        [team.id, parks.id],
      );
      await testDb.query(
        "karta_app",
        "insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, true)",
        [map.id, team.id],
      );
      const before = (await json(await asAdmin("GET", `/teams/${team.id}`))).team;
      expect(before).toMatchObject({
        memberCount: 1,
        layerCount: 1,
        mapCount: 1,
        maps: [{ id: map.id, slug: map.slug, title: "Doomed map", grants: true }],
      });
      expect((await call(tia.cookie, "GET", `/maps/${map.id}`)).status).toBe(200);
      expect((await asAdmin("DELETE", `/teams/${team.id}`)).status).toBe(204);
      expect((await call(tia.cookie, "GET", `/maps/${map.id}`)).status).toBe(404);
      expect((await json(await call(tia.cookie, "GET", "/me"))).user.teams).toEqual([readers]);
      const left = await testDb.query(
        "karta_app",
        `select (select count(*)::int from karta.permissions) as permissions,
           (select count(*)::int from karta.layers where id = $1) as layers,
           (select count(*)::int from karta.maps where id = $2) as maps`,
        [parks.id, map.id],
      );
      expect(left.rows).toEqual([{ permissions: 0, layers: 1, maps: 1 }]);
      await asAdmin("DELETE", `/maps/${map.id}`);
    });

    it("lists a team's permissions, with the row rule in words", async () => {
      await testDb.query(
        "karta_app",
        `insert into karta.permissions (team_id, layer_id, action, row_filter) values
         ($1, $2, 'read', '{"attr": "name", "op": "eq", "value": "A"}'),
         ($1, $3, 'read', null)`,
        [readers.id, parks.id, roads.id],
      );
      const res = await asAdmin("GET", `/teams/${readers.id}/permissions`);
      expect(res.status).toBe(200);
      const permissionList = await json(res);
      expectDocumented("listTeamPermissions", 200, permissionList);
      const { permissions } = permissionList;
      expect(permissions).toMatchObject([
        {
          teamId: readers.id,
          teamName: "Readers",
          layerId: parks.id,
          layerSlug: parks.slug,
          layerTitle: "Parks",
          rowFilter: { attr: "name", op: "eq", value: "A" },
          rowFilterText: expect.stringContaining("name"),
        },
        { layerId: roads.id, rowFilter: null, rowFilterText: null },
      ]);
      await testDb.query("karta_app", "delete from karta.permissions");
      expect((await asAdmin("GET", "/teams/nope/permissions")).status).toBe(404);
    });

    it("tells the catalog of every change of membership, role and team", async () => {
      const team = await addTeam(testDb, "Heard");
      const uma = await invite("Uma", "uma@example.test", "viewer", []);
      const client = await db.$client.connect();
      const seen: unknown[] = [];
      client.on("notification", (n) => seen.push(JSON.parse(n.payload ?? "")));
      await client.query("listen karta_catalog");
      const heard = async (change: () => Response | Promise<Response>) => {
        seen.length = 0;
        await change();
        await client.query("select 1");
        return [...seen];
      };
      const user = [{ entity: "user", id: uma.user.id, action: "update" }];
      const member = `/teams/${team.id}/members/${uma.user.id}`;
      expect(await heard(() => asAdmin("PUT", member))).toEqual(user);
      expect(await heard(() => asAdmin("DELETE", member))).toEqual(user);
      expect(
        await heard(() => asAdmin("PATCH", `/users/${uma.user.id}`, { teamIds: [team.id] })),
      ).toEqual(user);
      expect(
        await heard(() => asAdmin("PATCH", `/users/${uma.user.id}`, { role: "editor" })),
      ).toEqual(user);
      expect(await heard(() => asAdmin("DELETE", `/teams/${team.id}`))).toEqual([
        { entity: "team", id: team.id, action: "delete" },
      ]);
      await client.query("unlisten *");
      client.release();
    });
  });

  describe("non-admin maps and keys (D-085)", () => {
    it("makes a private map only from layers their teams read", async () => {
      const jo = await invite("Jo", "jo@example.test");
      const refused = await call(jo.cookie, "POST", "/maps", {
        title: "Mine",
        layerIds: [parks.id, roads.id],
      });
      // An unreadable layer answers as a missing one does (D-113).
      expect(refused.status).toBe(422);
      expect(await json(refused)).toEqual({
        error: "layer_not_found",
        id: parks.id,
        message: notAChoiceMessage("layer"),
      });
      const missingId = "00000000-0000-4000-8000-000000000000";
      const missing = await call(jo.cookie, "POST", "/maps", {
        title: "Mine",
        layerIds: [missingId],
      });
      expect(missing.status).toBe(422);
      expect(await json(missing)).toEqual({
        error: "layer_not_found",
        id: missingId,
        message: notAChoiceMessage("layer"),
      });

      await testDb.query(
        "karta_app",
        "insert into karta.permissions (team_id, layer_id, action) values ($1, $2, 'read')",
        [readers.id, parks.id],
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
        id: roads.id,
        message: notAChoiceMessage("layer"),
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
        message:
          "An admin made a key for this map, so only admins can change it. Ask one, or work on a copy.",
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
      expect(key).toMatchObject({ kind: "personal", user: { name: "Max" } });
      await asAdmin("POST", "/api-keys", { name: "Admin's" });

      const own = (await json(await call(max.cookie, "GET", "/api-keys"))).keys;
      expect(own.map((k: { id: string }) => k.id)).toEqual([key.id]);
      expect((await json(await call(ned.cookie, "GET", "/api-keys"))).keys).toEqual([]);
      const all = (await json(await asAdmin("GET", "/api-keys"))).keys;
      expect(all.map((k: { user: { name: string } }) => k.user.name).sort()).toEqual([
        "Ada",
        "Max",
      ]);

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
        audit: createAuditService(db),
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
          role: "viewer",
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
        { name: "Mail Fay", email: "Mail-Fay@Example.test", role: "viewer" },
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
          { name: "Mail Gus", email: "mail-gus@example.test", role: "viewer" },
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
          role: "viewer",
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
