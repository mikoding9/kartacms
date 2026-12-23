import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { ApiError } from "../errors.js";
import type { ApiKeyService } from "../keys/service.js";
import { apiKeyRoutes, parseExpiry } from "./api-keys.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const ADMIN: CurrentUser = {
  id: "admin-1",
  email: "a@example.test",
  name: "A",
  role: "admin",
  isAdmin: true,
  teams: [],
};

const calls: { name: string; args: unknown[] }[] = [];
const record =
  <T>(name: string, value: () => T) =>
  async (...args: unknown[]) => {
    calls.push({ name, args });
    return value();
  };

const keys: ApiKeyService = {
  list: record("list", () => []),
  createMapKey: record("createMapKey", () => {
    throw new ApiError(404, "map_not_found", "No map.");
  }),
  createPersonalKey: record("createPersonalKey", () => ({ key: { id: "k" }, secret: "s" })),
  revoke: record("revoke", () => ({ id: "k" })),
  resolve: record("resolve", () => undefined),
} as unknown as ApiKeyService;

function send(path: string, init: RequestInit = {}, user: CurrentUser = ADMIN) {
  const app = new Hono<AuthEnv>();
  app.use(async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route(
    "/api",
    apiKeyRoutes(keys, () => NOW),
  );
  return app.request(path, init);
}
const post = (path: string, body: unknown, user?: CurrentUser) =>
  send(
    path,
    {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    },
    user,
  );

beforeEach(() => {
  calls.length = 0;
});

describe("API key routes (D-072)", () => {
  it("creates a personal key for the signed-in admin, with an optional expiry", async () => {
    const res = await post("/api/api-keys", {
      name: "  QGIS  ",
      expiresAt: "2027-01-01T00:00:00Z",
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ key: { id: "k" }, secret: "s" });
    expect(calls).toEqual([
      {
        name: "createPersonalKey",
        args: [{ name: "QGIS", expiresAt: new Date("2027-01-01T00:00:00Z") }, "admin-1"],
      },
    ]);
    await post("/api/api-keys", { name: "Never", expiresAt: null });
    await post("/api/api-keys", { name: "Never either" });
    expect(calls.slice(1).map((c) => (c.args[0] as { expiresAt: unknown }).expiresAt)).toEqual([
      null,
      null,
    ]);
  });

  it("refuses bad names and expiries with 400 invalid_body", async () => {
    for (const body of [
      {},
      { name: "" },
      { name: "   " },
      { name: "x".repeat(101) },
      { name: "a", expiresAt: "tomorrow" },
      { name: "a", expiresAt: "2026-12-21" },
      { name: "a", expiresAt: "2026-12-21T11:59:59Z" },
      { name: "a", expiresAt: "2026-12-21T12:00:00Z" },
      { name: "a", expiresAt: "2031-12-21T12:00:01Z" },
      { name: "a", extra: true },
      "not json",
    ]) {
      const res = await post("/api/api-keys", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_body");
    }
    expect((await post("/api/api-keys", { name: "x".repeat(100) })).status).toBe(201);
    expect(
      (await post("/api/api-keys", { name: "a", expiresAt: "2031-12-21T12:00:00Z" })).status,
    ).toBe(201);
  });

  it("creates a map key, passing the service's 404 on", async () => {
    const res = await post("/api/maps/M/keys", { name: "Partner" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "map_not_found", message: "No map." });
    expect(calls).toEqual([
      { name: "createMapKey", args: ["M", { name: "Partner", expiresAt: null }, "admin-1"] },
    ]);
  });

  it("lists with filters, and refuses unknown filter values", async () => {
    expect((await send("/api/api-keys?kind=map&mapId=M&status=active")).status).toBe(200);
    expect((await send("/api/api-keys?status=")).status).toBe(200);
    expect(calls.map((c) => c.args[0])).toEqual([
      { kind: "map", mapId: "M", status: "active" },
      {},
    ]);
    expect((await send("/api/api-keys?kind=other")).status).toBe(400);
    expect((await send("/api/api-keys?status=used")).status).toBe(400);
  });

  it("revokes", async () => {
    const res = await post("/api/api-keys/K/revoke", "");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ key: { id: "k" } });
  });

  it("lets a non-admin list, make and revoke only their own personal keys (D-085)", async () => {
    const viewer = { ...ADMIN, id: "user-2", role: "viewer" as const, isAdmin: false };
    expect((await send("/api/api-keys?kind=personal", {}, viewer)).status).toBe(200);
    expect((await post("/api/api-keys", { name: "a" }, viewer)).status).toBe(201);
    expect((await post("/api/api-keys/K/revoke", "", viewer)).status).toBe(200);
    expect(calls).toEqual([
      { name: "list", args: [{ kind: "personal", ownerId: "user-2" }] },
      { name: "createPersonalKey", args: [{ name: "a", expiresAt: null }, "user-2"] },
      { name: "revoke", args: ["K", "user-2"] },
    ]);
    calls.length = 0;
    const res = await post("/api/maps/M/keys", { name: "a" }, viewer);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "admin_required",
      message: "Only admins can do this.",
    });
    expect(calls).toEqual([]);
  });

  it("lets an admin list and revoke every key", async () => {
    await send("/api/api-keys");
    await post("/api/api-keys/K/revoke", "");
    expect(calls).toEqual([
      { name: "list", args: [{}] },
      { name: "revoke", args: ["K", undefined] },
    ]);
  });
});

describe("parseExpiry", () => {
  it("accepts offsets and keeps the instant", () => {
    expect(parseExpiry("2027-01-01T02:00:00+02:00", NOW)?.toISOString()).toBe(
      "2027-01-01T00:00:00.000Z",
    );
    expect(parseExpiry(null, NOW)).toBeNull();
    expect(parseExpiry(undefined, NOW)).toBeNull();
  });
});
