import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OidcSettings } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { startTestProvider, type TestProvider } from "../testing/oidc-provider.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { type Auth, createAuth } from "./auth.js";
import { ensureFirstAdmin } from "./bootstrap.js";
import type { SignOnChange } from "./oidc.js";
import { MAX_TEAMS_PER_USER, type UserRole } from "./roles.js";

const APP_URL = "http://localhost:5173";
const ADMIN = { email: "admin@example.test", password: "correct horse battery" };

const cookieOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

describe.skipIf(!adminUrl)("single sign-on (integration, D-137)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let provider: TestProvider;
  const logs: string[] = [];

  const settings = (over: Partial<OidcSettings> = {}): OidcSettings => ({
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    name: "Test IdP",
    scopes: ["openid", "email", "profile"],
    trustEmail: false,
    createUsers: false,
    defaultRole: undefined,
    roleMapping: undefined,
    teamMapping: undefined,
    ...over,
  });
  const changes: (SignOnChange & { userId: string })[] = [];
  const authWith = (over: Partial<OidcSettings> = {}) =>
    createAuth({
      db,
      secret: "s".repeat(40),
      publicAppUrl: APP_URL,
      oidc: settings(over),
      log: (m) => logs.push(m),
      onSignOnChange: async (userId, change) => {
        changes.push({ userId, ...change });
      },
    });

  /**
   * The whole redirect dance: Karta → provider → Karta's callback. The result
   * is where the callback sends the browser, and the session cookie if any.
   */
  async function ssoSignIn(auth: Auth): Promise<{ location: string; cookie: string }> {
    const start = await auth.handler(
      new Request(`${APP_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP_URL },
        body: JSON.stringify({ provider: "oidc", callbackURL: "/", errorCallbackURL: "/login" }),
      }),
    );
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    expect(url.startsWith(`${provider.issuer}/authorize?`)).toBe(true);
    const authorize = new URL(url);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${APP_URL}/api/auth/callback/oidc`);
    const atProvider = await fetch(url, { redirect: "manual" });
    expect(atProvider.status).toBe(302);
    const callback = atProvider.headers.get("location") ?? "";
    const back = await auth.handler(
      new Request(callback, { headers: { cookie: cookieOf(start), origin: APP_URL } }),
    );
    expect(back.status).toBe(302);
    const cookie = back.headers
      .getSetCookie()
      .filter((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))
      .map((c) => c.split(";")[0])
      .join("; ");
    return { location: back.headers.get("location") ?? "", cookie };
  }

  const userNamed = async (email: string) => {
    const [row] = await db
      .select({ id: schema.users.id, role: schema.users.role })
      .from(schema.users)
      .where(eq(schema.users.email, email));
    return row;
  };
  const addUser = async (
    email: string,
    role: UserRole,
    status: "active" | "disabled" = "active",
  ) => {
    await db.insert(schema.users).values({ name: email, email, role, status });
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    provider = await startTestProvider();
    // Password users still work beside the provider.
    await ensureFirstAdmin(
      createAuth({ db, secret: "s".repeat(40), publicAppUrl: APP_URL }),
      db,
      ADMIN,
    );
  });
  afterAll(async () => {
    await provider?.close();
    await db?.$client.end();
    await testDb?.drop();
  });

  it("refuses someone with no Karta user while accounts just in time are off", async () => {
    provider.user = { sub: "s-stranger", email: "stranger@example.test", email_verified: true };
    const { location, cookie } = await ssoSignIn(authWith());
    expect(location).toMatch(/^\/login\?error=/);
    expect(cookie).toBe("");
    expect(await userNamed("stranger@example.test")).toBeUndefined();
  });

  it("links an existing user by verified email and starts a session", async () => {
    await addUser("ada@example.test", "viewer");
    provider.user = { sub: "s-ada", email: "ada@example.test", email_verified: true, name: "Ada" };
    const auth = authWith();
    const { location, cookie } = await ssoSignIn(auth);
    expect(location).toBe("/");
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.email).toBe("ada@example.test");
    const { rows } = await testDb.query(
      "karta_app",
      "select a.provider_id, a.account_id from karta.accounts a join karta.users u on u.id = a.user_id where u.email = 'ada@example.test'",
    );
    expect(rows).toEqual([{ provider_id: "oidc", account_id: "s-ada" }]);
    // The second time, the account is found by its subject.
    expect((await ssoSignIn(auth)).location).toBe("/");
  });

  it("refuses another subject with the address of someone already linked (D-167)", async () => {
    await addUser("reused@example.test", "publisher");
    const auth = authWith();
    provider.user = { sub: "s-first", email: "reused@example.test", email_verified: true };
    expect((await ssoSignIn(auth)).location).toBe("/");
    // The provider gave the address to someone else.
    provider.user = { sub: "s-second", email: "reused@example.test", email_verified: true };
    const { location, cookie } = await ssoSignIn(auth);
    expect(new URL(location, APP_URL).searchParams.get("error")).toBe("account_not_linked");
    expect(cookie).toBe("");
    // Trusting the provider's addresses doesn't change it.
    const trusted = await ssoSignIn(authWith({ trustEmail: true }));
    expect(new URL(trusted.location, APP_URL).searchParams.get("error")).toBe("account_not_linked");
    const { rows } = await testDb.query(
      "karta_app",
      "select a.account_id from karta.accounts a join karta.users u on u.id = a.user_id where u.email = 'reused@example.test'",
    );
    expect(rows).toEqual([{ account_id: "s-first" }]);
    // The first still signs in.
    provider.user = { sub: "s-first", email: "reused@example.test", email_verified: true };
    expect((await ssoSignIn(auth)).location).toBe("/");
  });

  it("does not link an unverified email unless the operator trusts the provider", async () => {
    await addUser("grace@example.test", "viewer");
    provider.user = { sub: "s-grace", email: "grace@example.test" };
    expect((await ssoSignIn(authWith())).location).toMatch(/^\/login\?error=/);
    expect((await ssoSignIn(authWith({ trustEmail: true }))).location).toBe("/");
  });

  it("refuses a disabled user", async () => {
    await addUser("off@example.test", "viewer", "disabled");
    provider.user = { sub: "s-off", email: "off@example.test", email_verified: true };
    const { location, cookie } = await ssoSignIn(authWith());
    expect(location).toMatch(/^\/login\?error=/);
    expect(cookie).toBe("");
  });

  it("creates a user just in time with the default role", async () => {
    provider.user = { sub: "s-new", email: "new@example.test", email_verified: true, name: "New" };
    const { location } = await ssoSignIn(authWith({ createUsers: true, defaultRole: "viewer" }));
    expect(location).toBe("/");
    expect((await userNamed("new@example.test"))?.role).toBe("viewer");
  });

  it("re-reads mapped groups at every sign-in", async () => {
    const mapped = {
      createUsers: true,
      defaultRole: "viewer" as const,
      roleMapping: {
        claim: "realm_access.roles",
        map: [
          ["gis-admins", "admin"],
          ["gis-team", "editor"],
        ] as [string, UserRole][],
      },
    };
    provider.user = {
      sub: "s-lin",
      email: "lin@example.test",
      email_verified: true,
      realm_access: { roles: ["staff", "gis-team"] },
    };
    expect((await ssoSignIn(authWith(mapped))).location).toBe("/");
    expect((await userNamed("lin@example.test"))?.role).toBe("editor");
    // Promoted in the directory: an admin role from the mapping is allowed.
    provider.user.realm_access = { roles: ["gis-admins"] };
    expect((await ssoSignIn(authWith(mapped))).location).toBe("/");
    expect((await userNamed("lin@example.test"))?.role).toBe("admin");
    // Removed from every mapped group: the default role.
    provider.user.realm_access = { roles: [] };
    expect((await ssoSignIn(authWith(mapped))).location).toBe("/");
    expect((await userNamed("lin@example.test"))?.role).toBe("viewer");
    // Without a default role, no mapped group means no session.
    const { location } = await ssoSignIn(authWith({ ...mapped, defaultRole: undefined }));
    expect(location).toMatch(/^\/login\?error=/);
  });

  it("never demotes the last active admin, and leaves password sign-in alone", async () => {
    const mapped = {
      roleMapping: { claim: "groups", map: [["staff", "viewer"]] as [string, UserRole][] },
    };
    // lin is an admin no longer; the first admin is the only one.
    provider.user = { sub: "s-admin", email: ADMIN.email, email_verified: true, groups: ["staff"] };
    const auth = authWith(mapped);
    expect((await ssoSignIn(auth)).location).toBe("/");
    expect((await userNamed(ADMIN.email))?.role).toBe("admin");
    expect(logs.some((m) => m.includes("last active admin"))).toBe(true);
    const password = await auth.handler(
      new Request(`${APP_URL}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP_URL },
        body: JSON.stringify(ADMIN),
      }),
    );
    expect(password.status).toBe(200);
    expect((await userNamed(ADMIN.email))?.role).toBe("admin");
  });

  describe("teams (D-167)", () => {
    const teamMapping = {
      claim: "groups",
      map: [
        ["forest", "Forestry"],
        ["trees", "FORESTRY"],
        ["roads", "Roads"],
        ["gone", "No such team"],
      ] as [string, string][],
    };
    const teamsOf = async (email: string) =>
      (
        await db
          .select({ name: schema.teams.name })
          .from(schema.teamMembers)
          .innerJoin(schema.teams, eq(schema.teams.id, schema.teamMembers.teamId))
          .innerJoin(schema.users, eq(schema.users.id, schema.teamMembers.userId))
          .where(eq(schema.users.email, email))
          .orderBy(schema.teams.name)
      ).map((t) => t.name);
    const join = async (email: string, team: string) =>
      testDb.query(
        "karta_app",
        `insert into karta.team_members (team_id, user_id)
         select t.id, u.id from karta.teams t, karta.users u where t.name = $1 and u.email = $2`,
        [team, email],
      );
    beforeAll(async () => {
      await db
        .insert(schema.teams)
        .values([{ name: "Forestry" }, { name: "Roads" }, { name: "By hand" }]);
    });

    it("puts a just-in-time user in every mapped team; a missing team is logged and skipped", async () => {
      provider.user = {
        sub: "s-tea",
        email: "tea@example.test",
        email_verified: true,
        groups: ["trees", "roads", "gone"],
      };
      const auth = authWith({ createUsers: true, defaultRole: "viewer", teamMapping });
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect((await userNamed("tea@example.test"))?.role).toBe("viewer");
      expect(await teamsOf("tea@example.test")).toEqual(["Forestry", "Roads"]);
      expect(logs.some((m) => m.includes('no team is named "No such team"'))).toBe(true);
    });

    it("re-reads them at each sign-in, and only in the teams the map names", async () => {
      await join("tea@example.test", "By hand");
      const auth = authWith({ teamMapping });
      provider.user = { ...provider.user, groups: ["roads"] };
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await teamsOf("tea@example.test")).toEqual(["By hand", "Roads"]);
      // No groups at all: out of every mapped team, and the role stays (no role map).
      provider.user = { ...provider.user, groups: undefined };
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await teamsOf("tea@example.test")).toEqual(["By hand"]);
      expect((await userNamed("tea@example.test"))?.role).toBe("viewer");
    });

    it("leaves teams alone without a team map", async () => {
      await join("tea@example.test", "Roads");
      expect((await ssoSignIn(authWith())).location).toBe("/");
      expect(await teamsOf("tea@example.test")).toEqual(["By hand", "Roads"]);
    });

    it("never goes over the limit, and still signs the person in", async () => {
      const full = await db
        .insert(schema.teams)
        .values(Array.from({ length: MAX_TEAMS_PER_USER - 2 }, (_, i) => ({ name: `Full ${i}` })))
        .returning({ name: schema.teams.name });
      for (const { name } of full) await join("tea@example.test", name);
      // By hand, Roads and the rest: at the limit. Roads leaves, Forestry takes its place.
      provider.user = { ...provider.user, groups: ["forest"] };
      const auth = authWith({ teamMapping });
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await teamsOf("tea@example.test")).toContain("Forestry");
      expect(await teamsOf("tea@example.test")).toHaveLength(MAX_TEAMS_PER_USER);
      provider.user = { ...provider.user, groups: ["forest", "roads"] };
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await teamsOf("tea@example.test")).not.toContain("Roads");
      expect(logs.some((m) => m.includes('not added to "Roads"'))).toBe(true);
    });

    it("tells the catalog when a role or team changed", async () => {
      const client = await db.$client.connect();
      const seen: string[] = [];
      client.on("notification", (n) => seen.push(n.payload ?? ""));
      await client.query("listen karta_catalog");
      const auth = authWith({ teamMapping });
      provider.user = { ...provider.user, groups: [] };
      await ssoSignIn(auth);
      const id = (await userNamed("tea@example.test"))?.id;
      await expect
        .poll(() => seen.map((p) => JSON.parse(p)))
        .toContainEqual({ entity: "user", id, action: "update" });
      seen.length = 0;
      await ssoSignIn(auth);
      await client.query("select 1");
      expect(seen).toEqual([]);
      await client.query("unlisten *");
      client.release();
    });
  });

  describe("whose claims they are (D-167)", () => {
    const mapped = {
      defaultRole: "viewer" as const,
      roleMapping: {
        claim: "groups",
        map: [
          ["g-admins", "admin"],
          ["g-editors", "editor"],
        ] as [string, UserRole][],
      },
      teamMapping: { claim: "groups", map: [["g-survey", "Survey"]] as [string, string][] },
    };
    const passwordSignIn = (auth: Auth) =>
      auth.handler(
        new Request(`${APP_URL}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: APP_URL },
          body: JSON.stringify(ADMIN),
        }),
      );
    const stateOf = async (email: string) => {
      const { rows } = await testDb.query(
        "superuser",
        `select u.role, array(select t.name from karta.team_members m
           join karta.teams t on t.id = m.team_id where m.user_id = u.id order by t.name) as teams
         from karta.users u where u.email = $1`,
        [email],
      );
      return rows[0];
    };
    beforeAll(async () => {
      await db.insert(schema.teams).values({ name: "Survey" });
    });

    it("follows the account when the email changes at the provider", async () => {
      await addUser("old@example.test", "viewer");
      const auth = authWith(mapped);
      provider.user = {
        sub: "s-moved",
        email: "old@example.test",
        email_verified: true,
        groups: ["g-admins", "g-survey"],
      };
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await stateOf("old@example.test")).toEqual({ role: "admin", teams: ["Survey"] });
      const id = (await userNamed("old@example.test"))?.id;
      const [survey] = await db
        .select({ id: schema.teams.id, name: schema.teams.name })
        .from(schema.teams)
        .where(eq(schema.teams.name, "Survey"));
      expect(changes.at(-1)).toEqual({
        userId: id,
        action: "update",
        role: { from: "viewer", to: "admin" },
        teamsAdded: [survey],
      });

      // Renamed there, and out of every group: the role and the team follow.
      provider.user = { ...provider.user, email: "renamed@example.test", groups: [] };
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await stateOf("old@example.test")).toEqual({ role: "viewer", teams: [] });
      expect(changes.at(-1)).toEqual({
        userId: id,
        action: "update",
        role: { from: "admin", to: "viewer" },
        teamsRemoved: [survey],
      });
      // Nothing new, nothing to record.
      const before = changes.length;
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(changes).toHaveLength(before);
    });

    it("is never the person who has the claims' email but another account", async () => {
      // The subject of old@example.test now carries someone else's address.
      await addUser("taken@example.test", "editor");
      provider.user = {
        ...provider.user,
        email: "taken@example.test",
        groups: ["g-admins", "g-survey"],
      };
      expect((await ssoSignIn(authWith(mapped))).location).toBe("/");
      expect(await stateOf("taken@example.test")).toEqual({ role: "editor", teams: [] });
      expect(await stateOf("old@example.test")).toEqual({ role: "admin", teams: ["Survey"] });
    });

    it("forgets a refused sign-in: its claims never reach a password sign-in", async () => {
      const auth = authWith(mapped);
      const before = await stateOf(ADMIN.email);
      expect(before.role).toBe("admin");
      provider.user = {
        sub: "s-impostor",
        email: ADMIN.email,
        email_verified: false,
        groups: ["g-editors", "g-survey"],
      };
      expect((await ssoSignIn(auth)).location).toMatch(/^\/login\?error=/);
      const count = changes.length;
      expect((await passwordSignIn(auth)).status).toBe(200);
      expect(await stateOf(ADMIN.email)).toEqual(before);
      expect(changes).toHaveLength(count);
    });

    it("reports an account made just in time", async () => {
      provider.user = {
        sub: "s-jit",
        email: "jit@example.test",
        email_verified: true,
        groups: ["g-editors", "g-survey"],
      };
      const count = changes.length;
      expect((await ssoSignIn(authWith({ ...mapped, createUsers: true }))).location).toBe("/");
      const userId = (await userNamed("jit@example.test"))?.id;
      expect(changes.slice(count)).toMatchObject([
        { userId, action: "create", role: "editor" },
        { userId, action: "update", teamsAdded: [{ name: "Survey" }] },
      ]);
    });
  });
});
