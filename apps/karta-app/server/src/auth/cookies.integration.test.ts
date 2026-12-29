/**
 * The sign-in cookies, as a browser gets them (D-257): bound to the exact host
 * over HTTPS, and as better-auth names them over plain HTTP.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OidcSettings } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { startTestProvider, type TestProvider } from "../testing/sso-provider.js";
import { type Auth, createAuth } from "./auth.js";
import { ensureFirstAdmin } from "./bootstrap.js";

const HTTPS_URL = "https://maps.example.test";
const HTTP_URL = "http://localhost:5173";
const ADMIN = { email: "admin@example.test", password: "correct horse battery" };

/** One `Set-Cookie` header: its name, its value and its attributes, lower-cased. */
function parse(header: string) {
  const [pair = "", ...rest] = header.split(";").map((part) => part.trim());
  const at = pair.indexOf("=");
  return {
    name: pair.slice(0, at),
    value: pair.slice(at + 1),
    attributes: rest.map((a) => a.toLowerCase()),
  };
}
const setCookies = (res: Response) => res.headers.getSetCookie().map(parse);
/** What a browser would send back: the cookies that were not cleared. */
const cookieOf = (res: Response) =>
  setCookies(res)
    .filter((c) => !c.attributes.includes("max-age=0"))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");

describe.skipIf(!adminUrl)("sign-in cookies (integration, D-257)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let provider: TestProvider;

  const sso = (): OidcSettings => ({
    type: "oidc",
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    name: "Test IdP",
    scopes: ["openid", "email", "profile"],
    trustEmail: false,
    createUsers: false,
    personalTeams: false,
    personalTeamsPublic: false,
    defaultRole: undefined,
    roleMapping: undefined,
    teamMapping: undefined,
  });
  const authAt = (publicAppUrl: string) =>
    createAuth({ db, secret: "s".repeat(40), publicAppUrl, sso: sso() });
  const post = (auth: Auth, url: string, path: string, body: unknown, cookie?: string) =>
    auth.handler(
      new Request(`${url}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: url,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  const sessionOf = async (auth: Auth, url: string, cookie: string) => {
    const res = await auth.handler(
      new Request(`${url}/api/auth/get-session`, { headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { user: { email: string } } | null;
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    provider = await startTestProvider();
    await ensureFirstAdmin(authAt(HTTP_URL), db, ADMIN);
    await db
      .insert(schema.users)
      .values({ name: "Ada", email: "ada@example.test", role: "viewer", status: "active" });
  });
  afterAll(async () => {
    await provider?.close();
    await db?.$client.end();
    await testDb?.drop();
  });

  /** What `__Host-` demands of a cookie, and what Karta's cookies always carry. */
  const expectHostBound = (cookie: ReturnType<typeof parse>) => {
    expect(cookie.name.startsWith("__Host-karta.")).toBe(true);
    expect(cookie.attributes).toContain("path=/");
    expect(cookie.attributes).toContain("secure");
    expect(cookie.attributes).toContain("httponly");
    expect(cookie.attributes).toContain("samesite=lax");
    expect(cookie.attributes.some((a) => a.startsWith("domain"))).toBe(false);
  };

  describe("over HTTPS", () => {
    it("binds the session cookie to the host, and reads it back", async () => {
      const auth = authAt(HTTPS_URL);
      const res = await post(auth, HTTPS_URL, "/sign-in/email", ADMIN);
      expect(res.status).toBe(200);
      const set = setCookies(res);
      expect(set.map((c) => c.name)).toEqual(["__Host-karta.session_token"]);
      expect(res.headers.getSetCookie()[0]).toMatch(
        /^__Host-karta\.session_token=[^;]+; Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
      );
      for (const cookie of set) expectHostBound(cookie);

      const cookie = cookieOf(res);
      expect((await sessionOf(auth, HTTPS_URL, cookie))?.user.email).toBe(ADMIN.email);

      // A new password gives a new session, in a cookie of the same name.
      const changed = await post(
        auth,
        HTTPS_URL,
        "/change-password",
        { currentPassword: ADMIN.password, newPassword: "another horse battery" },
        cookie,
      );
      expect(changed.status).toBe(200);
      const fresh = setCookies(changed).filter((c) => !c.attributes.includes("max-age=0"));
      expect(fresh.map((c) => c.name)).toEqual(["__Host-karta.session_token"]);
      for (const c of fresh) expectHostBound(c);
      expect(await sessionOf(auth, HTTPS_URL, cookie)).toBeNull();
      const now = cookieOf(changed);
      expect((await sessionOf(auth, HTTPS_URL, now))?.user.email).toBe(ADMIN.email);
      const back = await post(
        auth,
        HTTPS_URL,
        "/change-password",
        { currentPassword: "another horse battery", newPassword: ADMIN.password },
        now,
      );
      expect(back.status).toBe(200);
      const last = cookieOf(back);

      // Signing out clears the same names, with what `__Host-` demands.
      const out = await post(auth, HTTPS_URL, "/sign-out", {}, last);
      expect(out.status).toBe(200);
      const cleared = setCookies(out);
      expect(cleared.map((c) => c.name)).toContain("__Host-karta.session_token");
      for (const c of cleared) {
        expect(c.attributes).toContain("max-age=0");
        expectHostBound(c);
      }
      expect(await sessionOf(auth, HTTPS_URL, last)).toBeNull();
    });

    it("binds the cookie of a session that is not remembered", async () => {
      const auth = authAt(HTTPS_URL);
      const res = await post(auth, HTTPS_URL, "/sign-in/email", { ...ADMIN, rememberMe: false });
      expect(res.status).toBe(200);
      const set = setCookies(res);
      expect(set.map((c) => c.name).sort()).toEqual([
        "__Host-karta.dont_remember",
        "__Host-karta.session_token",
      ]);
      for (const cookie of set) {
        expectHostBound(cookie);
        // Gone when the browser closes.
        expect(cookie.attributes.some((a) => a.startsWith("max-age"))).toBe(false);
      }
      expect((await sessionOf(auth, HTTPS_URL, cookieOf(res)))?.user.email).toBe(ADMIN.email);
    });

    it("binds the state of a sign-in through the provider, and finishes it", async () => {
      const auth = authAt(HTTPS_URL);
      provider.user = { sub: "s-ada", email: "ada@example.test", email_verified: true };
      const start = await post(auth, HTTPS_URL, "/sign-in/social", {
        provider: "oidc",
        callbackURL: "/",
        errorCallbackURL: "/login",
      });
      expect(start.status).toBe(200);
      const state = setCookies(start);
      expect(state.map((c) => c.name)).toEqual(["__Host-karta.state"]);
      for (const cookie of state) expectHostBound(cookie);

      const { url } = (await start.json()) as { url: string };
      const atProvider = await fetch(url, { redirect: "manual" });
      const callback = atProvider.headers.get("location") ?? "";
      expect(callback.startsWith(`${HTTPS_URL}/api/auth/callback/oidc?`)).toBe(true);

      // Without the state cookie, or with the old name, the sign-in fails.
      for (const cookie of [
        "",
        cookieOf(start).replace("__Host-karta.", "__Secure-better-auth."),
      ]) {
        const refused = await auth.handler(new Request(callback, { headers: { cookie } }));
        expect(refused.status).toBe(302);
        expect(refused.headers.get("location")).toMatch(/error=/);
        expect(cookieOf(refused)).not.toMatch(/session_token=/);
      }

      const back = await auth.handler(
        new Request(callback, { headers: { cookie: cookieOf(start) } }),
      );
      expect(back.status).toBe(302);
      expect(back.headers.get("location")).toBe("/");
      const set = setCookies(back);
      expect(set.map((c) => c.name)).toContain("__Host-karta.session_token");
      for (const cookie of set) expectHostBound(cookie);
      expect((await sessionOf(auth, HTTPS_URL, cookieOf(back)))?.user.email).toBe(
        "ada@example.test",
      );
    });

    it("takes a cookie of the old name for no session, without an error", async () => {
      const auth = authAt(HTTPS_URL);
      const res = await post(auth, HTTPS_URL, "/sign-in/email", ADMIN);
      const value = setCookies(res)[0]?.value ?? "";
      // Even a signed, live token is not read under another name.
      for (const cookie of [
        "__Secure-better-auth.session_token=anything",
        `__Secure-better-auth.session_token=${value}`,
        `better-auth.session_token=${value}`,
      ]) {
        expect(await sessionOf(auth, HTTPS_URL, cookie)).toBeNull();
      }
      const live = await sessionOf(auth, HTTPS_URL, `__Host-karta.session_token=${value}`);
      expect(live?.user.email).toBe(ADMIN.email);
    });
  });

  describe("over plain HTTP", () => {
    it("keeps better-auth's names, without Secure", async () => {
      const auth = authAt(HTTP_URL);
      const res = await post(auth, HTTP_URL, "/sign-in/email", { ...ADMIN, rememberMe: false });
      expect(res.status).toBe(200);
      const set = setCookies(res);
      expect(set.map((c) => c.name).sort()).toEqual([
        "better-auth.dont_remember",
        "better-auth.session_token",
      ]);
      for (const cookie of set) {
        expect(cookie.attributes).toEqual(["path=/", "httponly", "samesite=lax"]);
      }
      expect((await sessionOf(auth, HTTP_URL, cookieOf(res)))?.user.email).toBe(ADMIN.email);

      const start = await post(auth, HTTP_URL, "/sign-in/social", {
        provider: "oidc",
        callbackURL: "/",
        errorCallbackURL: "/login",
      });
      const state = setCookies(start);
      expect(state.map((c) => c.name)).toEqual(["better-auth.state"]);
      expect(state[0]?.attributes).not.toContain("secure");
      expect(state[0]?.attributes.some((a) => a.startsWith("domain"))).toBe(false);

      const out = await post(auth, HTTP_URL, "/sign-out", {}, cookieOf(res));
      expect(out.status).toBe(200);
      expect(setCookies(out).map((c) => c.name)).toContain("better-auth.session_token");
    });
  });
});
