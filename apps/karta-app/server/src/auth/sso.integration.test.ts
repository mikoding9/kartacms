import type { ServerResponse } from "node:http";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { GitHubSettings, OAuth2Settings, OidcSettings, SsoSettings } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { startTestProvider, type TestProvider } from "../testing/sso-provider.js";
import { type Auth, createAuth } from "./auth.js";
import { ensureFirstAdmin } from "./bootstrap.js";
import { MAX_TEAMS_PER_USER, type UserRole } from "./roles.js";
import { nameAccountOrigins, type SignOnChange } from "./sso.js";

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
    ...over,
  });
  const changes: (SignOnChange & { userId: string })[] = [];
  const authWith = (over: Partial<OidcSettings> = {}) => authFor(settings(over));
  const authFor = (sso: SsoSettings) =>
    createAuth({
      db,
      secret: "s".repeat(40),
      publicAppUrl: APP_URL,
      sso,
      log: (m) => logs.push(m),
      onSignOnChange: async (userId, change) => {
        changes.push({ userId, ...change });
      },
    });

  /**
   * The whole redirect dance: Karta → provider → Karta's callback. The result
   * is where the callback sends the browser, and the session cookie if any.
   */
  async function ssoSignIn(
    auth: Auth,
    type: SsoSettings["type"] = "oidc",
    pkce = true,
    more: Record<string, unknown> = {},
  ): Promise<{ location: string; cookie: string }> {
    const start = await auth.handler(
      new Request(`${APP_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP_URL },
        body: JSON.stringify({
          ...more,
          provider: type,
          callbackURL: "/",
          errorCallbackURL: "/login",
        }),
      }),
    );
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    expect(url.startsWith(`${provider.issuer}/authorize?`)).toBe(true);
    const authorize = new URL(url);
    expect(authorize.searchParams.get("code_challenge_method")).toBe(pkce ? "S256" : null);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${APP_URL}/api/auth/callback/${type}`);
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

  it("takes no ID token that comes without the redirect (D-223)", async () => {
    await addUser("bare@x.test", "viewer");
    const token = provider.idToken({ sub: "bare", email: "bare@x.test", email_verified: true });
    const res = await authWith().handler(
      new Request(`${APP_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP_URL },
        body: JSON.stringify({ provider: "oidc", idToken: { token } }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "ID_TOKEN_NOT_SUPPORTED" });
    expect(res.headers.getSetCookie()).toEqual([]);
    const { rows } = await testDb.query(
      "karta_app",
      "select 1 from karta.accounts a join karta.users u on u.id = a.user_id where u.email = 'bare@x.test'",
    );
    expect(rows).toEqual([]);
  });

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
    expect(rows).toEqual([{ provider_id: "oidc", account_id: `${provider.issuer} s-ada` }]);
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
    expect(rows).toEqual([{ account_id: `${provider.issuer} s-first` }]);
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

  describe("plain OAuth 2.0 (D-194)", () => {
    const plain = () => ({
      authorizeUrl: `${provider.issuer}/authorize`,
      tokenUrl: `${provider.issuer}/token`,
      profileUrl: `${provider.issuer}/user`,
      pkce: true,
    });
    const common = () => {
      const { type: _type, issuer: _issuer, ...rest } = settings();
      return { ...rest, createUsers: true, defaultRole: "viewer" as const };
    };
    const github = (over: Partial<GitHubSettings> = {}): GitHubSettings => ({
      ...common(),
      ...plain(),
      type: "github",
      name: "GitHub",
      emailsUrl: `${provider.issuer}/emails`,
      scopes: ["user:email"],
      ...over,
    });
    const oauth2 = (over: Partial<OAuth2Settings> = {}): OAuth2Settings => ({
      ...common(),
      ...plain(),
      type: "oauth2",
      scopes: [],
      fields: { id: "id", email: "email", emailVerified: "email_verified", name: "name" },
      ...over,
    });
    const errorOf = ({ location }: { location: string }) =>
      new URL(location, APP_URL).searchParams.get("error");
    const accountsOf = async (email: string) =>
      (
        await testDb.query(
          "karta_app",
          `select a.provider_id, a.account_id, a.access_token, a.refresh_token, a.id_token
           from karta.accounts a join karta.users u on u.id = a.user_id where u.email = $1`,
          [email],
        )
      ).rows;
    const mail = (email: string, primary = true, verified = true) => ({ email, primary, verified });
    afterEach(() => {
      provider.intercept = undefined;
      provider.pkce = true;
      expect(logs.filter((line) => [...provider.tokens].some((t) => line.includes(t)))).toEqual([]);
    });

    it("signs in with GitHub: the hidden primary address, and the numeric id", async () => {
      provider.profile = { id: 583231, login: "octo", name: "Octo Cat", email: null };
      provider.emails = [mail("old@octo.test", false), mail("Octo@octo.test")];
      const auth = authFor(github());
      const { location, cookie } = await ssoSignIn(auth, "github");
      expect(location).toBe("/");
      const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
      expect(session?.user).toMatchObject({ email: "octo@octo.test", name: "Octo Cat" });
      // The provider's tokens are not kept.
      expect(await accountsOf("octo@octo.test")).toEqual([
        {
          provider_id: "github",
          account_id: "583231",
          access_token: null,
          refresh_token: null,
          id_token: null,
        },
      ]);
    });

    it("knows a person by the id: a new login and address are theirs, an old login is not", async () => {
      provider.profile = { id: 583231, login: "renamed" };
      provider.emails = [mail("new@octo.test")];
      const auth = authFor(github());
      const { cookie } = await ssoSignIn(auth, "github");
      const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
      expect(session?.user.email).toBe("octo@octo.test");
      // Someone else takes the login that became free, and even the address.
      provider.profile = { id: 999, login: "octo" };
      provider.emails = [mail("octo@octo.test")];
      expect(errorOf(await ssoSignIn(auth, "github"))).toBe("account_not_linked");
      expect(await accountsOf("octo@octo.test")).toHaveLength(1);
    });

    it("never links or makes an account by an address GitHub hasn't verified", async () => {
      const before = await userNamed(ADMIN.email);
      provider.profile = { id: 666, login: "mallory", email: ADMIN.email };
      provider.emails = [mail(ADMIN.email, true, false), mail("mallory@evil.test", false)];
      expect(errorOf(await ssoSignIn(authFor(github()), "github"))).toBe("account_not_linked");
      provider.emails = [mail("nobody-yet@octo.test", true, false)];
      expect(errorOf(await ssoSignIn(authFor(github()), "github"))).toBe("email_not_verified");
      provider.emails = [];
      expect(errorOf(await ssoSignIn(authFor(github()), "github"))).toBe("email_not_found");
      expect(await userNamed(ADMIN.email)).toEqual(before);
      expect(await userNamed("nobody-yet@octo.test")).toBeUndefined();
      expect(await userNamed("mallory@evil.test")).toBeUndefined();
    });

    it("refuses strangers while accounts just in time are off", async () => {
      provider.profile = { id: 1, login: "stranger" };
      provider.emails = [mail("stranger@octo.test")];
      const auth = authFor(github({ createUsers: false, defaultRole: undefined }));
      expect(errorOf(await ssoSignIn(auth, "github"))).toBe("signup_disabled");
    });

    it("reads any provider's profile, nested fields, groups and all", async () => {
      provider.profile = {
        data: { uid: "u-1", mail: "nested@example.test", ok: "true", full: "Nes Ted" },
        groups: ["gis"],
      };
      const auth = authFor(
        oauth2({
          fields: {
            id: "data.uid",
            email: "data.mail",
            emailVerified: "data.ok",
            name: "data.full",
          },
          roleMapping: { claim: "groups", map: [["gis", "editor"]] },
        }),
      );
      expect((await ssoSignIn(auth, "oauth2")).location).toBe("/");
      expect((await userNamed("nested@example.test"))?.role).toBe("editor");
      expect(await accountsOf("nested@example.test")).toMatchObject([
        {
          provider_id: "oauth2",
          account_id: `${provider.issuer}/user#data.uid u-1`,
          access_token: null,
        },
      ]);
      // The groups are read again each time.
      provider.profile = { ...(provider.profile as object), groups: [] };
      expect((await ssoSignIn(auth, "oauth2")).location).toBe("/");
      expect((await userNamed("nested@example.test"))?.role).toBe("viewer");
    });

    it("takes an unverified address only from a provider the operator trusts", async () => {
      provider.profile = { id: 7, email: "own@example.test", name: "Own" };
      expect(errorOf(await ssoSignIn(authFor(oauth2()), "oauth2"))).toBe("email_not_verified");
      provider.profile = { id: 7, email: "own@example.test", email_verified: false };
      expect(errorOf(await ssoSignIn(authFor(oauth2()), "oauth2"))).toBe("email_not_verified");
      provider.profile = { id: 7, email: "own@example.test" };
      const trusted = authFor(oauth2({ trustEmail: true }));
      expect((await ssoSignIn(trusted, "oauth2")).location).toBe("/");
    });

    it("signs in without PKCE where a provider refuses it", async () => {
      provider.pkce = false;
      provider.profile = { id: "p", email: "plain@example.test", email_verified: true };
      expect((await ssoSignIn(authFor(oauth2({ pkce: false })), "oauth2", false)).location).toBe(
        "/",
      );
    });

    it("refuses a profile without a usable id", async () => {
      for (const id of [undefined, null, "", 1.5, 2 ** 53, {}, true]) {
        provider.profile = { id, email: "noid@example.test", email_verified: true };
        expect(errorOf(await ssoSignIn(authFor(oauth2()), "oauth2"))).toBe(
          "unable_to_get_user_info",
        );
      }
      expect(await userNamed("noid@example.test")).toBeUndefined();
    });

    it("refuses the sign-in when the provider fails, whatever it answers", async () => {
      const answers: [path: string, answer: (res: ServerResponse) => void, error: string][] = [
        [
          "/token",
          (r) => r.writeHead(200).end('{"error":"bad_verification_code"}'),
          "invalid_code",
        ],
        ["/token", (r) => r.writeHead(500).end("oops"), "invalid_code"],
        ["/user", (r) => r.writeHead(200).end("<html>Sign in</html>"), "unable_to_get_user_info"],
        ["/user", (r) => r.writeHead(200).end("[]"), "unable_to_get_user_info"],
        [
          "/user",
          (r) => r.writeHead(302, { location: "/emails" }).end(),
          "unable_to_get_user_info",
        ],
        ["/user", (r) => r.destroy(), "unable_to_get_user_info"],
        ["/user", (r) => r.end(`"${"x".repeat(2 ** 21)}"`), "unable_to_get_user_info"],
        ["/emails", (r) => r.writeHead(404).end("{}"), "unable_to_get_user_info"],
      ];
      provider.profile = { id: 583231, login: "octo" };
      provider.emails = [mail("octo@octo.test")];
      const auth = authFor(github());
      for (const [path, answer, error] of answers) {
        provider.intercept = (asked, res) => {
          if (asked !== path) return false;
          answer(res);
          return true;
        };
        const result = await ssoSignIn(auth, "github");
        expect(errorOf(result), path).toBe(error);
        expect(result.cookie).toBe("");
      }
    });

    it("makes one account when a person signs in twice at the same time", async () => {
      provider.profile = { id: 42, login: "twice" };
      provider.emails = [mail("twice@octo.test")];
      const auth = authFor(github());
      const both = await Promise.all([ssoSignIn(auth, "github"), ssoSignIn(auth, "github")]);
      expect(both.some((r) => r.location === "/")).toBe(true);
      expect(await accountsOf("twice@octo.test")).toHaveLength(1);
      expect((await ssoSignIn(auth, "github")).location).toBe("/");
    });

    it("keeps strangers out whatever they ask better-auth for", async () => {
      provider.profile = { id: 4242, login: "pushy" };
      provider.emails = [mail("pushy@octo.test")];
      const auth = authFor(github({ createUsers: false, defaultRole: "publisher" }));
      const result = await ssoSignIn(auth, "github", true, { requestSignUp: true });
      expect(errorOf(result)).toBe("signup_disabled");
      expect(await userNamed("pushy@octo.test")).toBeUndefined();
    });

    it("doesn't take another provider's id 1 for the first one's", async () => {
      await addUser("one@example.test", "publisher");
      provider.profile = { id: 1, email: "one@example.test", email_verified: true };
      expect((await ssoSignIn(authFor(oauth2()), "oauth2")).location).toBe("/");
      // The same settings, but for the addresses: another provider.
      const moved = authFor(oauth2({ profileUrl: `${provider.issuer}/user?b` }));
      provider.profile = { id: 1, email: "mallory@evil.test", email_verified: false };
      expect(errorOf(await ssoSignIn(moved, "oauth2"))).toBe("email_not_verified");
      // The person themselves comes back by their verified address, and has one account.
      provider.profile = { id: 77, email: "one@example.test", email_verified: true };
      expect((await ssoSignIn(moved, "oauth2")).location).toBe("/");
      const accounts = await accountsOf("one@example.test");
      expect(accounts).toHaveLength(1);
      expect(accounts[0].account_id).toMatch(/\?b#id 77$/);
    });

    it("links one of two accounts with the same address that come at once", async () => {
      await addUser("raced@octo.test", "publisher");
      const auth = authFor(github());
      for (let n = 0; n < 5; n++) {
        let asked = 0;
        // Each sign-in is told another id; the address is the same.
        provider.intercept = (path, res) => {
          if (path !== "/user") return false;
          res.end(JSON.stringify({ id: 7000 + n * 2 + (asked++ % 2), login: "r" }));
          return true;
        };
        provider.emails = [mail("raced@octo.test")];
        await Promise.all([ssoSignIn(auth, "github"), ssoSignIn(auth, "github")]);
        expect(await accountsOf("raced@octo.test")).toHaveLength(1);
      }
    });

    it("takes only what is an email address, and a name of a sane length", async () => {
      const auth = authFor(oauth2());
      await addUser("kim@x.test", "admin");
      for (const email of ["\u212Aim@x.test", "nobody", "a b@x.test", "x@x.test, y@x.test"]) {
        provider.profile = { id: `bad ${email.length}`, email, email_verified: true };
        expect(errorOf(await ssoSignIn(auth, "oauth2")), email).toBe("email_not_valid");
      }
      provider.profile = {
        id: "long",
        email: "long@x.test",
        email_verified: true,
        name: "n".repeat(9e5),
      };
      expect((await ssoSignIn(auth, "oauth2")).location).toBe("/");
      const { rows } = await testDb.query(
        "superuser",
        "select length(name) as n from karta.users where email = 'long@x.test'",
      );
      expect(rows).toEqual([{ n: 100 }]);
      provider.profile = { id: " long", email: "long@x.test", email_verified: true };
      expect(errorOf(await ssoSignIn(auth, "oauth2"))).toBe("unable_to_get_user_info");
    });

    it("answers none of better-auth's routes on accounts and their tokens", async () => {
      provider.profile = { id: "routes", email: "routes@x.test", email_verified: true };
      const auth = authFor(oauth2());
      const { cookie } = await ssoSignIn(auth, "oauth2");
      for (const path of ["link-social", "unlink-account", "get-access-token", "refresh-token"]) {
        const answer = await auth.handler(
          new Request(`${APP_URL}/api/auth/${path}`, {
            method: "POST",
            headers: { cookie, origin: APP_URL, "content-type": "application/json" },
            body: JSON.stringify({ provider: "oauth2", providerId: "oauth2" }),
          }),
        );
        expect(answer.status, path).toBe(404);
      }
    });

    it("leaves no session to someone who is disabled or deleted while signing in", async () => {
      const auth = authFor(oauth2());
      for (const [n, change] of [
        [1, "update karta.users set status = 'disabled' where id = $1"],
        [2, "delete from karta.users where id = $1"],
      ] as const) {
        const email = `meanwhile${n}@x.test`;
        provider.profile = { id: email, email, email_verified: true };
        expect((await ssoSignIn(auth, "oauth2")).location).toBe("/");
        const id = (await userNamed(email))?.id;
        const admin = new pg.Client({ connectionString: testDb.urlFor("superuser") });
        await admin.connect();
        try {
          await admin.query("begin");
          await admin.query("select from karta.users where id = $1 for update", [id]);
          await admin.query("delete from karta.sessions where user_id = $1", [id]);
          const signIn = ssoSignIn(auth, "oauth2");
          await new Promise((resolve) => setTimeout(resolve, 300));
          await admin.query(change, [id]);
          await admin.query("commit");
          expect((await signIn).location).toMatch(n === 2 ? /^\S*\/login\?error=/ : /./);
        } finally {
          await admin.end();
        }
        const { rows } = await testDb.query(
          "superuser",
          "select 1 from karta.sessions where user_id = $1",
          [id],
        );
        expect(rows).toEqual([]);
      }
    });

    it("signs in many new people at once, and needs one connection for each", async () => {
      const auth = authFor(oauth2());
      let n = 0;
      provider.intercept = (path, res) => {
        if (path !== "/user") return false;
        const id = `crowd${n++}`;
        res.end(JSON.stringify({ id, email: `${id}@x.test`, email_verified: true }));
        return true;
      };
      const all = await Promise.all(Array.from({ length: 25 }, () => ssoSignIn(auth, "oauth2")));
      expect(all.map((r) => r.location)).toEqual(all.map(() => "/"));

      const narrow = createDb(testDb.urlFor("karta_app"), "5s");
      narrow.$client.options.max = 1;
      try {
        const alone = createAuth({
          db: narrow,
          secret: "s".repeat(40),
          publicAppUrl: APP_URL,
          sso: oauth2({ roleMapping: { claim: "groups", map: [["g", "editor"]] } }),
        });
        const { location, cookie } = await ssoSignIn(alone, "oauth2");
        expect(location).toBe("/");
        const password = await alone.handler(
          new Request(`${APP_URL}/api/auth/sign-in/email`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: APP_URL },
            body: JSON.stringify(ADMIN),
          }),
        );
        expect(password.status).toBe(200);
        const change = (from: string, to: string, as: string) =>
          alone.handler(
            new Request(`${APP_URL}/api/auth/change-password`, {
              method: "POST",
              headers: { "content-type": "application/json", origin: APP_URL, cookie: as },
              body: JSON.stringify({
                currentPassword: from,
                newPassword: to,
                revokeOtherSessions: true,
              }),
            }),
          );
        const cookies = (r: Response) =>
          r.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
        const other = "another long password";
        const changed = await change(ADMIN.password, other, cookies(password));
        expect(changed.status).toBe(200);
        expect((await change(other, ADMIN.password, cookies(changed))).status).toBe(200);
        expect(cookie).not.toBe("");
      } finally {
        await narrow.$client.end();
      }
    });

    it("keeps an account from before 0.6.0 for the person it was made for", async () => {
      await addUser("boss@x.test", "admin");
      await testDb.query(
        "superuser",
        `insert into karta.accounts (provider_id, account_id, user_id)
         select 'oidc', '0.5 old-boss', id from karta.users where email = 'boss@x.test'`,
      );
      await nameAccountOrigins(db, settings());
      await nameAccountOrigins(db, settings());
      provider.user = { sub: "newcomer", email: "boss@x.test", email_verified: true };
      expect(errorOf(await ssoSignIn(authWith()))).toBe("account_not_linked");
      // Known by the id, whatever the address is now.
      provider.user = { sub: "old-boss", email: "moved@x.test", email_verified: false };
      const auth = authWith();
      const { cookie } = await ssoSignIn(auth);
      const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
      expect(session?.user.email).toBe("boss@x.test");
      expect(await accountsOf("boss@x.test")).toMatchObject([
        { account_id: `${provider.issuer} old-boss` },
      ]);
    });

    it("never logs what a failed request said", async () => {
      provider.profile = { id: 5 };
      const before = logs.length;
      const secret = "https://user:hunter2@127.0.0.1:1/me";
      await ssoSignIn(authFor(oauth2({ profileUrl: secret })), "oauth2");
      const lines = logs.slice(before).join("\n");
      expect(lines).toMatch(/profile address failed/);
      expect(lines).not.toContain("hunter2");
    });

    it("refuses a callback with another state", async () => {
      const auth = authFor(github());
      const forged = await auth.handler(
        new Request(`${APP_URL}/api/auth/callback/github?code=x&state=forged`),
      );
      expect(forged.headers.get("location")).toMatch(/error=/);
      expect(forged.headers.getSetCookie().some((c) => c.includes("session_token=ey"))).toBe(false);
    });
  });

  describe("personal teams (D-195)", () => {
    const personal = { createUsers: true, defaultRole: "publisher" as const, personalTeams: true };
    const person = (sub: string, name: string, groups?: string[]) => {
      provider.user = { sub, email: `${sub}@own.test`, email_verified: true, name, groups };
    };
    const teamsOf = async (sub: string) =>
      (
        await testDb.query(
          "superuser",
          `select t.name, t.personal_user_id = u.id as own, t.can_make_public as public,
             (select count(*)::int from karta.team_members a where a.team_id = t.id) as members
           from karta.team_members m join karta.teams t on t.id = m.team_id
           join karta.users u on u.id = m.user_id where u.email = $1 order by t.name`,
          [`${sub}@own.test`],
        )
      ).rows;

    it("makes a team with the account, once, numbered when the name is taken", async () => {
      person("kim1", "Kim Lee");
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      const own = { name: "Kim Lee", own: true, public: false, members: 1 };
      expect(await teamsOf("kim1")).toEqual([own]);
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      expect(await teamsOf("kim1")).toEqual([own]);
      person("kim2", "KIM lee");
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      expect(await teamsOf("kim2")).toEqual([{ ...own, name: "KIM lee 2" }]);
    });

    it("lets the team make things public where the operator says so (D-208)", async () => {
      person("open", "Open");
      const auth = authWith({ ...personal, personalTeamsPublic: true });
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await teamsOf("open")).toMatchObject([{ name: "Open", own: true, public: true }]);
    });

    it("makes one account and one team when a person signs in twice at once", async () => {
      person("twin", "Twin");
      const auth = authWith(personal);
      const all = await Promise.all([1, 2, 3, 4].map(() => ssoSignIn(auth)));
      expect(all.some((r) => r.location === "/")).toBe(true);
      expect(await teamsOf("twin")).toMatchObject([{ name: "Twin", own: true }]);
      expect((await ssoSignIn(auth)).location).toBe("/");
    });

    it("gives many people of one name a team each", async () => {
      const auth = authWith(personal);
      // One after the other: the stand-in provider knows one person at a time.
      for (let n = 0; n < 23; n++) {
        person(`same${n}`, "Same Name");
        expect((await ssoSignIn(auth)).location).toBe("/");
      }
      const { rows } = await testDb.query(
        "superuser",
        "select count(*)::int as n from karta.teams where name like 'Same Name%'",
      );
      expect(rows).toEqual([{ n: 23 }]);
    });

    it("gives none to who has an account already, nor without the setting", async () => {
      await addUser("there@own.test", "publisher");
      person("there", "There");
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      expect(await teamsOf("there")).toEqual([]);
      person("off", "Off");
      expect((await ssoSignIn(authWith({ ...personal, personalTeams: false }))).location).toBe("/");
      expect(await teamsOf("off")).toEqual([]);
    });

    it("keeps the team personal when its person is deleted", async () => {
      person("gone", "Depot");
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      expect(await teamsOf("gone")).toMatchObject([{ name: "Depot", own: true }]);
      await testDb.query("superuser", "delete from karta.users where email = 'gone@own.test'");
      person("mapped2", "Mapper", ["depot"]);
      const teamMapping = { claim: "groups", map: [["depot", "Depot"]] as [string, string][] };
      expect((await ssoSignIn(authWith({ ...personal, teamMapping }))).location).toBe("/");
      expect(await teamsOf("mapped2")).toMatchObject([{ name: "Mapper" }]);
    });

    it("never names a team after an address", async () => {
      provider.user = { sub: "nameless", email: "nameless@own.test", email_verified: true };
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      expect(await teamsOf("nameless")).toMatchObject([{ name: "Personal", own: true }]);
    });

    it("makes no account without the team", async () => {
      await testDb.query(
        "superuser",
        `create function karta.no_team() returns trigger language plpgsql as
           'begin raise exception ''no''; end';
         create trigger no_team before insert on karta.teams for each row execute function karta.no_team()`,
      );
      person("half", "Half");
      try {
        const { location, cookie } = await ssoSignIn(authWith(personal));
        expect(location).toMatch(/error=/);
        expect(cookie).toBe("");
      } finally {
        await testDb.query("superuser", "drop function karta.no_team cascade");
      }
      expect(await userNamed("half@own.test")).toBeUndefined();
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      expect(await teamsOf("half")).toHaveLength(1);
    });

    it("never puts mapped people in someone's own team, whatever its name", async () => {
      person("squat", "Planning");
      expect((await ssoSignIn(authWith(personal))).location).toBe("/");
      person("mapped", "Mapped", ["plan"]);
      const map: [string, string][] = [["plan", "Planning"]];
      const auth = authWith({ ...personal, teamMapping: { claim: "groups", map } });
      expect((await ssoSignIn(auth)).location).toBe("/");
      expect(await teamsOf("mapped")).toMatchObject([{ name: "Mapped", own: true }]);
      expect(await teamsOf("squat")).toMatchObject([{ name: "Planning", members: 1 }]);
    });
  });
});
