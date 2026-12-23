import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { generateKey } from "../keys/key.js";
import type { ApiKeyService, ResolvedApiKey } from "../keys/service.js";
import { unusedService } from "../testing/catalog.js";
import { createTileTokenService } from "../tiles/token.js";
import { apiRoutes } from "./api.js";
import { tileTokenRoutes } from "./tile-tokens.js";

const T0 = new Date("2026-12-21T12:00:00Z");
const LAYER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const editor: CurrentUser = {
  id: "user-1",
  email: "editor@example.test",
  name: "Editor",
  role: "editor",
  isAdmin: false,
  teams: [
    { id: "team-a", name: "A" },
    { id: "team-b", name: "B" },
  ],
};

function setup(user: CurrentUser = editor) {
  const tokens = createTileTokenService({ secret: "s".repeat(40), ttlSeconds: 300, now: () => T0 });
  const app = new Hono<AuthEnv>();
  app.use(async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route(
    "/api",
    tileTokenRoutes(tokens, () => T0),
  );
  const post = (body?: string, headers: Record<string, string> = {}) =>
    app.request("/api/tile-tokens", {
      method: "POST",
      ...(body === undefined ? {} : { body }),
      headers: { "content-type": "application/json", ...headers },
    });
  return { tokens, post };
}

describe("POST /tile-tokens", () => {
  it("exchanges the session for a token carrying the user's sub, teams and admin flag", async () => {
    const { tokens, post } = setup();
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { token: string; expiresAt: string; expiresIn: number };
    expect(body.expiresAt).toBe("2026-12-21T12:05:00.000Z");
    expect(body.expiresIn).toBe(300);
    expect(await tokens.verify(body.token)).toEqual({
      ok: true,
      caller: {
        kind: "token",
        claims: { sub: "user-1", teams: ["team-a", "team-b"], admin: false },
        expiresAt: new Date(body.expiresAt),
      },
    });
  });

  it("carries the admin flag and a layer limit", async () => {
    const { tokens, post } = setup({ ...editor, role: "admin", isAdmin: true });
    const res = await post(JSON.stringify({ layers: [LAYER, LAYER] }));
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    const result = await tokens.verify(token);
    expect(result.ok && result.caller.kind === "token" && result.caller.claims).toEqual({
      sub: "user-1",
      teams: ["team-a", "team-b"],
      admin: true,
      layers: [LAYER],
    });
  });

  it("accepts an empty object", async () => {
    const { post } = setup();
    expect((await post("{}")).status).toBe(200);
  });

  it("rejects bad bodies", async () => {
    const { post } = setup();
    for (const body of [
      "not json",
      "[]",
      "null",
      JSON.stringify({ layers: ["not-a-uuid"] }),
      JSON.stringify({ layers: LAYER }),
      JSON.stringify({ layers: [LAYER], admin: true }),
      JSON.stringify({ layers: Array.from({ length: 501 }, () => LAYER) }),
    ]) {
      const res = await post(body);
      expect(res.status, body.slice(0, 40)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_body");
    }
  });
});

describe("POST /api/tile-tokens with an API key (D-072)", () => {
  const ADMIN: CurrentUser = {
    ...editor,
    id: "admin-1",
    role: "admin",
    isAdmin: true,
    teams: [],
  };
  const mapKey = generateKey();
  const personalKey = generateKey();
  const shortKey = generateKey();
  const orphanKey = generateKey();
  const disabledKey = generateKey();
  const editorKey = generateKey();
  const user = (over: Partial<NonNullable<ResolvedApiKey["user"]>> = {}) => ({
    ...ADMIN,
    active: true,
    ...over,
  });
  const made = { name: "Key", prefix: "abcdefghij", access: "read" as const };
  const resolved = new Map<string, ResolvedApiKey>([
    [
      mapKey.key,
      { id: "k-map", ...made, kind: "map", mapId: "map-1", expiresAt: null, user: user() },
    ],
    [
      personalKey.key,
      { id: "k-me", ...made, kind: "personal", mapId: null, expiresAt: null, user: user() },
    ],
    [
      shortKey.key,
      {
        id: "k-short",
        ...made,
        kind: "map",
        mapId: "map-1",
        expiresAt: new Date(T0.getTime() + 60_000),
        user: null,
      },
    ],
    [
      orphanKey.key,
      { id: "k-o", ...made, kind: "personal", mapId: null, expiresAt: null, user: null },
    ],
    [
      disabledKey.key,
      {
        id: "k-d",
        ...made,
        kind: "personal",
        mapId: null,
        expiresAt: null,
        user: user({ active: false }),
      },
    ],
    [
      editorKey.key,
      {
        id: "k-e",
        ...made,
        kind: "personal",
        mapId: null,
        expiresAt: null,
        user: {
          ...editor,
          active: true,
        },
      },
    ],
  ]);
  const resolvedWith: string[] = [];
  const keys: ApiKeyService = {
    ...unusedService<ApiKeyService>(),
    resolve: async (presented) => {
      resolvedWith.push(presented);
      return resolved.get(presented);
    },
  };
  const tokens = createTileTokenService({ secret: "s".repeat(40), ttlSeconds: 300, now: () => T0 });
  let sessionsResolved = 0;
  const app = new Hono();
  app.route(
    "/api",
    apiRoutes({
      authHandler: async () => new Response(null),
      resolveUser: async (h) => {
        sessionsResolved++;
        return h.get("cookie") === "session=admin" ? ADMIN : null;
      },
      publicAppUrl: "http://localhost:5173",
      registry: unusedService(),
      uploads: unusedService(),
      jobs: unusedService(),
      tokens,
      styles: unusedService(),
      spriteSets: unusedService(),
      fonts: unusedService(),
      maps: unusedService(),
      basemaps: unusedService(),
      apiKeys: keys,
      users: unusedService(),
      teams: unusedService(),
      now: () => T0,
    }),
  );
  const exchange = (headers: Record<string, string>, body?: string) =>
    app.request("/api/tile-tokens", {
      method: "POST",
      headers,
      ...(body === undefined ? {} : { body }),
    });
  const claimsOf = async (res: Response) => {
    const { token } = (await res.json()) as { token: string };
    const verified = await tokens.verify(token);
    return verified.ok && verified.caller.kind === "token" ? verified.caller : undefined;
  };

  it("turns a map key into a map token, without a session", async () => {
    sessionsResolved = 0;
    const res = await exchange({ Authorization: `Bearer ${mapKey.key}` });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await claimsOf(res))?.claims).toEqual({
      sub: "key:k-map",
      teams: [],
      admin: false,
      map: "map-1",
    });
    expect(sessionsResolved).toBe(0);
  });

  it("turns a personal key into its user's own claims", async () => {
    const res = await exchange({ Authorization: `Bearer ${personalKey.key}` });
    expect(res.status).toBe(200);
    expect((await claimsOf(res))?.claims).toEqual({
      sub: "admin-1",
      teams: [],
      admin: true,
    });
    const limited = await exchange(
      { Authorization: `Bearer ${personalKey.key}` },
      JSON.stringify({ layers: [LAYER] }),
    );
    expect((await claimsOf(limited))?.claims.layers).toEqual([LAYER]);
    const asEditor = await exchange({ Authorization: `Bearer ${editorKey.key}` });
    expect((await claimsOf(asEditor))?.claims).toEqual({
      sub: "user-1",
      teams: ["team-a", "team-b"],
      admin: false,
    });
  });

  it("never outlives the key", async () => {
    const res = await exchange({ Authorization: `Bearer ${shortKey.key}` });
    const body = (await res.clone().json()) as { expiresAt: string; expiresIn: number };
    expect(body.expiresAt).toBe("2026-12-21T12:01:00.000Z");
    expect(body.expiresIn).toBe(60);
    expect((await claimsOf(res))?.expiresAt.toISOString()).toBe("2026-12-21T12:01:00.000Z");
  });

  it("refuses a bad, unknown, orphaned or disabled user's key with 401 invalid_api_key", async () => {
    for (const value of [
      "karta_nope",
      generateKey().key,
      orphanKey.key,
      disabledKey.key,
      `${mapKey.key}x`,
    ]) {
      const res = await exchange({ Authorization: `Bearer ${value}` });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("invalid_api_key");
      expect(body.message).not.toContain(value);
    }
  });

  it("lets the key win over a session cookie, also when the key is bad", async () => {
    const withMap = await exchange({
      Authorization: `Bearer ${mapKey.key}`,
      cookie: "session=admin",
    });
    expect((await claimsOf(withMap))?.claims.map).toBe("map-1");
    const bad = await exchange({ Authorization: "Bearer karta_nope", cookie: "session=admin" });
    expect(bad.status).toBe(401);
  });

  it("falls back to the session without a key, as before", async () => {
    const withSession = await exchange({ cookie: "session=admin" });
    expect((await claimsOf(withSession))?.claims).toEqual({
      sub: "admin-1",
      teams: [],
      admin: true,
    });
    expect((await exchange({})).status).toBe(401);
    // A bearer that is not a key is not a credential for /api.
    expect((await exchange({ Authorization: "Bearer some-token" })).status).toBe(401);
  });

  it("checks the body after the key", async () => {
    const res = await exchange({ Authorization: `Bearer ${mapKey.key}` }, "not json");
    expect(res.status).toBe(400);
  });

  it("accepts a map key only on the exchange, whatever cookie comes with it", async () => {
    for (const [path, method] of [
      ["/api/maps", "GET"],
      ["/api/me", "GET"],
      ["/api/tile-tokens", "GET"],
      ["/api/auth/get-session", "GET"],
    ] as const) {
      sessionsResolved = 0;
      const res = await app.request(path, {
        method,
        headers: { Authorization: `Bearer ${mapKey.key}`, cookie: "session=admin" },
      });
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ error: "key_not_allowed" });
      expect(sessionsResolved).toBe(0);
    }
  });
});
