/**
 * A first password that is temporary (D-259), with better-auth and PostgreSQL:
 * the seed, what the person may ask meanwhile, and the three ways the mark goes.
 */
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuditService } from "../audit/service.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { type ApiKeyService, createApiKeyService } from "../keys/service.js";
import { apiRoutes } from "../routes/api.js";
import { unusedService } from "../testing/catalog.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createUserService, type UserService } from "../users/service.js";
import { type Auth, createAuth } from "./auth.js";
import { ensureFirstAdmin } from "./bootstrap.js";
import { sessionResolver } from "./guard.js";

const APP_URL = "http://localhost:5173";
const ADMIN = { email: "admin@example.test", password: "the one in the env file" };
const OWN = "only the admin knows this";
const REFUSAL = {
  error: "password_change_required",
  message: "Choose your own password before you go on.",
};

describe.skipIf(!adminUrl)("a temporary first password (integration, D-259)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let auth: Auth;
  let app: Hono;
  let apiKeys: ApiKeyService;
  let users: UserService;
  let adminId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    auth = createAuth({ db, secret: "s".repeat(40), publicAppUrl: APP_URL });
    apiKeys = createApiKeyService(db);
    users = createUserService(db, {
      publicAppUrl: APP_URL,
      hashPassword: async (password) => (await auth.$context).password.hash(password),
      audit: createAuditService(db),
    });
    app = new Hono();
    app.route(
      "/api",
      apiRoutes({
        authHandler: auth.handler,
        resolveUser: sessionResolver(auth, db),
        publicAppUrl: APP_URL,
        registry: unusedService(),
        uploads: unusedService(),
        jobs: unusedService(),
        tokens: unusedService(),
        styles: unusedService(),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: unusedService(),
        basemaps: unusedService(),
        apiKeys,
        users,
        teams: unusedService(),
      }),
    );
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const json = { "content-type": "application/json", origin: APP_URL };
  const signIn = (password: string) =>
    app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ email: ADMIN.email, password }),
    });
  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const session = async (password: string) => {
    const res = await signIn(password);
    expect(res.status).toBe(200);
    return cookieOf(res);
  };
  const ask = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...json, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const changePassword = (cookie: string, currentPassword: string, newPassword: string) =>
    ask("POST", "/api/auth/change-password", { cookie }, { currentPassword, newPassword });
  const marked = async () =>
    (await testDb.query("superuser", "select must_change_password as m from karta.users")).rows[0]
      .m as boolean;
  const mark = () =>
    testDb.query("superuser", "update karta.users set must_change_password = true");
  const me = async (headers: Record<string, string>) => {
    const res = await ask("GET", "/api/me", headers);
    expect(res.status).toBe(200);
    return ((await res.json()) as { user: { mustChangePassword: boolean } }).user;
  };
  const newKey = async (access: "read" | "write") =>
    (
      await apiKeys.createPersonalKey(
        { name: access, access, expiresAt: new Date(Date.now() + 86_400_000) },
        adminId,
      )
    ).secret;

  it("seeds the first admin with the mark when the setting says so", async () => {
    expect(await ensureFirstAdmin(auth, db, { ...ADMIN, temporary: true })).toBe("created");
    const { rows } = await testDb.query(
      "superuser",
      "select id, must_change_password as m from karta.users",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].m).toBe(true);
    adminId = rows[0].id;
  });

  it("lets their session see who they are, and refuses the rest of /api", async () => {
    const cookie = await session(ADMIN.password);
    expect((await me({ cookie })).mustChangePassword).toBe(true);
    const own = await app.request("/api/auth/get-session", { headers: { cookie } });
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ user: { email: ADMIN.email } });
    for (const [method, path] of [
      ["GET", "/api/me/storage"],
      ["PATCH", "/api/me"],
      ["GET", "/api/layers"],
      ["POST", "/api/layers"],
      ["GET", "/api/maps"],
      ["GET", "/api/users"],
      ["POST", "/api/users"],
      ["GET", "/api/api-keys"],
      ["POST", "/api/api-keys"],
      ["POST", "/api/tile-tokens"],
      ["POST", "/api/mcp"],
      ["GET", "/api/no-such-route"],
    ] as const) {
      const res = await ask(method, path, { cookie }, method === "GET" ? undefined : {});
      // The MCP server takes no session at all.
      if (path === "/api/mcp") {
        expect(res.status).toBe(401);
        continue;
      }
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toEqual(REFUSAL);
    }
    // What needs no session stays open.
    expect((await app.request("/api/health")).status).toBe(200);
    expect((await app.request("/api/openapi.json")).status).toBe(200);
  });

  it("refuses their API keys the same way, the MCP server included", async () => {
    const key = { authorization: `Bearer ${await newKey("read")}` };
    for (const [method, path] of [
      ["GET", "/api/me"],
      ["GET", "/api/layers"],
      // Open to keys since D-264, and still behind this gate.
      ["GET", "/api/me/storage"],
      ["POST", "/api/mcp"],
    ] as const) {
      const res = await ask(method, path, key, method === "GET" ? undefined : {});
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toEqual(REFUSAL);
    }
  });

  it("keeps the mark when the new password is the temporary one, or the current one is wrong", async () => {
    const cookie = await session(ADMIN.password);
    const same = await changePassword(cookie, ADMIN.password, ADMIN.password);
    expect(same.status).toBe(400);
    expect(await same.json()).toMatchObject({
      code: "PASSWORD_UNCHANGED",
      message: "This is the password you were given. Choose another that only you know.",
    });
    const wrong = await changePassword(cookie, "not the password at all", OWN);
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: "INVALID_PASSWORD" });
    expect(await marked()).toBe(true);
    // Nothing of the refused change stayed: the session goes on, still held.
    expect((await me({ cookie })).mustChangePassword).toBe(true);
    expect((await ask("GET", "/api/me/storage", { cookie })).status).toBe(403);
  });

  it("lifts the mark when they choose their own password, and goes on in the same browser", async () => {
    const read = { authorization: `Bearer ${await newKey("read")}` };
    const cookie = await session(ADMIN.password);
    const changed = await changePassword(cookie, ADMIN.password, OWN);
    expect(changed.status).toBe(200);
    expect(await marked()).toBe(false);
    const next = cookieOf(changed);
    expect(next).toMatch(/session_token=/);
    expect((await me({ cookie: next })).mustChangePassword).toBe(false);
    expect((await ask("GET", "/api/me/storage", { cookie: next })).status).toBe(200);
    expect((await ask("GET", "/api/api-keys", { cookie: next })).status).toBe(200);
    // A key that reads outlives a new password (D-223), and works again.
    expect((await me(read)).mustChangePassword).toBe(false);
    expect((await signIn(ADMIN.password)).status).toBe(401);
  });

  it("lets someone without the mark keep their password as it is", async () => {
    const cookie = await session(OWN);
    expect((await changePassword(cookie, OWN, OWN)).status).toBe(200);
  });

  it("lets them sign out while the mark holds", async () => {
    await mark();
    const cookie = await session(OWN);
    expect((await ask("GET", "/api/layers", { cookie })).status).toBe(403);
    expect((await ask("POST", "/api/auth/sign-out", { cookie }, {})).status).toBe(200);
    expect((await ask("GET", "/api/me", { cookie })).status).toBe(401);
  });

  it("lifts the mark through a reset link, but not for the same password", async () => {
    expect(await marked()).toBe(true);
    const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
    const { link } = await users.createLink(adminId, adminId);
    const token = tokenOf(link.url);
    const same = await ask("POST", `/api/invitations/${token}`, {}, { password: OWN });
    expect(same.status).toBe(400);
    expect(await same.json()).toEqual({
      error: "password_unchanged",
      message: "This is the password you were given. Choose another that only you know.",
    });
    expect(await marked()).toBe(true);
    // The link was not used up by the refusal.
    const other = await ask(
      "POST",
      `/api/invitations/${token}`,
      {},
      { password: "another one of their own" },
    );
    expect(other.status).toBe(204);
    expect(await marked()).toBe(false);
    const cookie = await session("another one of their own");
    expect((await me({ cookie })).mustChangePassword).toBe(false);
    expect((await ask("GET", "/api/me/storage", { cookie })).status).toBe(200);
  });
});
