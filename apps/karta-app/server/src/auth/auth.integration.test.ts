import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { parseServerRoles } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { noBundledGlyphs, snapshotOf, unusedService } from "../testing/catalog.js";
import { fakeQueue, fakeStorage } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { liveTileService } from "../tiles/cached.js";
import { createLiveTileEngine } from "../tiles/live.js";
import { createTileTokenService } from "../tiles/token.js";
import { createUploadService } from "../uploads/service.js";
import { type Auth, createAuth } from "./auth.js";
import { ensureFirstAdmin } from "./bootstrap.js";
import { sessionResolver } from "./guard.js";

const APP_URL = "http://localhost:5173";
const ADMIN = { email: "admin@example.test", password: "correct horse battery" };

describe.skipIf(!adminUrl)("auth (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let auth: Auth;
  let app: ReturnType<typeof createApp>;
  /** Sign-ins handed to the audit log (D-145). */
  const signIns: [string, string][] = [];

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    // The runtime role, as in production.
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const jobs = createJobService(db, fakeQueue());
    auth = createAuth({
      db,
      secret: "s".repeat(40),
      publicAppUrl: APP_URL,
      onSignIn: async (userId, path) => {
        signIns.push([userId, path]);
      },
    });
    const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });
    app = createApp({
      serverRole: parseServerRoles("all"),
      pub: {
        catalog: {
          listening: true,
          current: async () => snapshotOf(),
        },
        tokens,
        basemapStyles: { get: async () => undefined },
        ogcBaseUrl: `${APP_URL}/ogc`,
        pubBaseUrl: `${APP_URL}/pub`,
        glyphs: noBundledGlyphs,
        storage: fakeStorage(),
      },
      ogc: {
        catalog: {
          layerBySlug: async () => undefined,
          current: async () => snapshotOf(),
        },
        tiles: liveTileService(createLiveTileEngine(db)),
        tokens,
        baseUrl: `${APP_URL}/ogc`,
        pubBaseUrl: `${APP_URL}/pub`,
        bundledFonts: [],
      },
      api: {
        authHandler: auth.handler,
        resolveUser: sessionResolver(auth, db),
        publicAppUrl: APP_URL,
        registry: createLayerRegistry(db, { dataSchema: "karta_data", jobs }),
        uploads: createUploadService(db, fakeStorage(), jobs, { maxBytes: 1024 }),
        jobs,
        tokens,
        styles: unusedService(),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: unusedService(),
        basemaps: unusedService(),
        apiKeys: unusedService(),
        users: unusedService(),
        teams: unusedService(),
      },
    });
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const signIn = (email: string, password: string) =>
    app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP_URL },
      body: JSON.stringify({ email, password }),
    });
  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

  it("does nothing without admin settings", async () => {
    expect(await ensureFirstAdmin(auth, db, undefined)).toBe("not-configured");
  });

  it("creates the first admin exactly once, even when replicas race", async () => {
    const results = await Promise.all([
      ensureFirstAdmin(auth, db, ADMIN),
      ensureFirstAdmin(auth, db, ADMIN),
    ]);
    expect(results.sort()).toEqual(["created", "users-exist"]);
    const { rows } = await testDb.query(
      "karta_app",
      "select u.email, u.role, u.must_change_password as marked, a.provider_id, a.password like '%:%' as hashed from karta.users u join karta.accounts a on a.user_id = u.id",
    );
    // Without the setting, the password is theirs to keep (D-259).
    expect(rows).toEqual([
      { email: ADMIN.email, role: "admin", marked: false, provider_id: "credential", hashed: true },
    ]);
    expect(await ensureFirstAdmin(auth, db, { ...ADMIN, email: "other@example.test" })).toBe(
      "users-exist",
    );
  });

  it("needs only one connection for it (D-223)", async () => {
    const one = createDb(testDb.urlFor("karta_app"), "5s", 1);
    try {
      expect(await ensureFirstAdmin(auth, one, ADMIN)).toBe("users-exist");
    } finally {
      await one.$client.end();
    }
  }, 10_000);

  it("refuses a wrong password and has no sign-up", async () => {
    const wrong = await signIn(ADMIN.email, "wrong password here");
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD" });
    const signUp = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP_URL },
      body: JSON.stringify({ email: "new@example.test", password: "long enough pw", name: "N" }),
    });
    expect(signUp.ok).toBe(false);
    const { rows } = await testDb.query("karta_app", "select count(*)::int as n from karta.users");
    expect(rows[0].n).toBe(1);
  });

  it("signs the admin in; the session reaches /api/me", async () => {
    expect((await app.request("/api/me")).status).toBe(401);
    const res = await signIn(ADMIN.email, ADMIN.password);
    expect(res.status).toBe(200);
    expectDocumented("signIn", 200, await res.clone().json());
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/session_token=/);
    expect(signIns.at(-1)?.[1]).toBe("/api/auth/sign-in/email");
    const session = await app.request("/api/auth/get-session", { headers: { cookie } });
    expectDocumented("getSession", 200, await session.json());
    const none = await app.request("/api/auth/get-session");
    expect(await none.json()).toBeNull();
    const me = await app.request("/api/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: unknown }).user).toMatchObject({
      email: ADMIN.email,
      role: "admin",
      abilities: ["administer", "manage_layers", "edit_features"],
      teams: [],
      listsAll: false,
      mustChangePassword: false,
    });
  });

  it("knows no unlisted route, and refuses cross-origin changes", async () => {
    // A viewer, inserted directly; the users API is tested in src/users.
    const ctx = await auth.$context;
    const hash = await ctx.password.hash("editor password 1");
    const user = await testDb.query(
      "karta_app",
      "insert into karta.users (name, email, role) values ('Ed', 'ed@example.test', 'editor') returning id",
    );
    await testDb.query(
      "karta_app",
      `insert into karta.accounts (user_id, provider_id, account_id, password) values ('${user.rows[0].id}', 'credential', '${user.rows[0].id}', '${hash}')`,
    );

    const editor = cookieOf(await signIn("ed@example.test", "editor password 1"));
    const admin = cookieOf(await signIn(ADMIN.email, ADMIN.password));
    // No such route: 404 for whoever is signed in (D-220).
    const post = (cookie: string, origin?: string) =>
      app.request("/api/anything", {
        method: "POST",
        headers: { cookie, ...(origin ? { origin } : {}) },
      });
    expect((await app.request("/api/me", { headers: { cookie: editor } })).status).toBe(200);
    expect((await post(editor, APP_URL)).status).toBe(404);
    expect((await post(admin, APP_URL)).status).toBe(404);
    expect((await post(admin, "https://evil.example")).status).toBe(403);
  });

  it("never lets someone change their name, picture or role through better-auth", async () => {
    const editor = cookieOf(await signIn("ed@example.test", "editor password 1"));
    const update = (body: unknown) =>
      app.request("/api/auth/update-user", {
        method: "POST",
        headers: { cookie: editor, origin: APP_URL, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await update({ role: "admin" })).status).toBe(404);
    const all = { name: "x".repeat(10_000), image: "https://example.test/x", role: "admin" };
    expect((await update(all)).status).toBe(404);
    const { rows } = await testDb.query(
      "karta_app",
      "select name, image, role from karta.users where email = 'ed@example.test'",
    );
    expect(rows).toEqual([{ name: "Ed", image: null, role: "editor" }]);
  });

  it("resolves the person's teams by name, with every request", async () => {
    const editor = cookieOf(await signIn("ed@example.test", "editor password 1"));
    const me = async () =>
      (
        (await (await app.request("/api/me", { headers: { cookie: editor } })).json()) as {
          user: { teams: { name: string }[]; abilities: string[] };
        }
      ).user;
    expect(await me()).toMatchObject({ role: "editor", abilities: ["edit_features"], teams: [] });
    await testDb.query(
      "karta_app",
      `with t as (insert into karta.teams (name) values ('Zoo'), ('air'), ('Bees'), ('Not mine') returning id, name)
       insert into karta.team_members (team_id, user_id)
       select t.id, u.id from t, karta.users u where u.email = 'ed@example.test' and t.name <> 'Not mine'`,
    );
    expect((await me()).teams.map((t) => t.name)).toEqual(["air", "Bees", "Zoo"]);
  });

  it("ends a disabled user's sessions at once and refuses new ones", async () => {
    const editor = cookieOf(await signIn("ed@example.test", "editor password 1"));
    await testDb.query(
      "karta_app",
      "update karta.users set status = 'disabled' where email = 'ed@example.test'",
    );
    expect((await app.request("/api/me", { headers: { cookie: editor } })).status).toBe(401);
    const refused = await signIn("ed@example.test", "editor password 1");
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ code: "FAILED_TO_CREATE_SESSION" });
  });
});
