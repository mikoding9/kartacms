import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { ApiKeyService, ResolvedApiKey } from "../keys/service.js";
import { type AuthEnv, type CurrentUser, guardApi, keyGate, type LayerRight } from "./guard.js";
import { REQUIREMENTS, requirementFor } from "./requirements.js";

const APP = "http://localhost:5173";
const ADMIN: CurrentUser = {
  id: "u1",
  email: "a@example.test",
  name: "A",
  role: "admin",
  isAdmin: true,
  teams: [],
};
const VIEWER: CurrentUser = { ...ADMIN, id: "u2", role: "viewer", isAdmin: false };
const EDITOR: CurrentUser = { ...VIEWER, role: "editor" };
const PUBLISHER: CurrentUser = { ...VIEWER, role: "publisher" };
const ID = "00000000-0000-4000-8000-000000000001";

function request(
  method: string,
  path: string,
  user: CurrentUser,
  origin?: string,
  right?: (user: CurrentUser, id: string) => Promise<LayerRight>,
) {
  const app = new Hono<AuthEnv>();
  app.use(async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.use("*", guardApi(APP, right));
  app.all("*", (c) => c.json({ reached: true }));
  return app.request(path, { method, headers: origin ? { origin } : {} });
}

describe("what a route needs (D-171)", () => {
  const need = (method: string, path: string) => requirementFor(method, path)?.requirement.need;

  it("knows no row for a path or a method that has none, so only admins get through", async () => {
    for (const [method, path] of [
      ["DELETE", "/api/maps"],
      ["POST", `/api/maps/${ID}/duplicate/x`],
      ["PATCH", "/api/me/x"],
      ["PUT", `/api/layers/${ID}/items/${ID}`],
      ["GET", "/api/brand-new"],
      ["OPTIONS", "/api/me"],
    ] as const) {
      expect(need(method, path), path).toBeUndefined();
      expect((await request(method, path, PUBLISHER, APP)).status, path).toBe(404);
      expect((await request(method, path, ADMIN, APP)).status, path).toBe(200);
    }
  });

  it("judges HEAD as GET, and gives the path's parameters decoded", () => {
    expect(need("HEAD", "/api/users")).toBe("admin");
    expect(requirementFor("HEAD", `/api/layers/${ID}/attributes/a%20b/stats`)?.params).toEqual({
      id: ID,
      name: "a b",
    });
  });

  it("gives an ability's routes to the roles that have it", async () => {
    expect((await request("GET", "/api/uploads", PUBLISHER)).status).toBe(200);
    expect((await request("GET", "/api/uploads", ADMIN)).status).toBe(200);
    for (const user of [VIEWER, EDITOR]) {
      const res = await request("GET", "/api/uploads", user);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "ability_required" });
    }
  });

  it("gives a layer's routes to who manages it, hiding a layer the person can't read", async () => {
    const path = `/api/layers/${ID}/refresh`;
    const ask = (user: CurrentUser, right: LayerRight) =>
      request("POST", path, user, APP, async (_user, id) => {
        expect(id).toBe(ID);
        return right;
      });
    expect((await ask(PUBLISHER, "manages")).status).toBe(200);
    const reads = await ask(PUBLISHER, "reads");
    expect(reads.status).toBe(403);
    expect(await reads.json()).toMatchObject({ error: "manage_required" });
    const none = await ask(PUBLISHER, "none");
    expect(none.status).toBe(404);
    expect(await none.json()).toMatchObject({ error: "layer_not_found" });
    // Nothing given to the guard: no right.
    expect((await request("POST", path, PUBLISHER, APP)).status).toBe(404);
    // Admins aren't asked about.
    expect((await ask(ADMIN, "none")).status).toBe(200);
  });

  it("answers 403 admin_required to a non-admin, and lets an admin through", async () => {
    const refused = await request("POST", "/api/users", VIEWER, APP);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: "admin_required",
      message: "Only admins can do this.",
    });
    expect((await request("GET", "/api/users", VIEWER)).status).toBe(403);
    expect((await request("POST", "/api/maps", VIEWER, APP)).status).toBe(200);
    expect((await request("GET", "/api/maps", VIEWER)).status).toBe(200);
    expect((await request("POST", "/api/users", ADMIN, APP)).status).toBe(200);
    expect((await request("GET", "/api/users", ADMIN)).status).toBe(200);
  });

  it("refuses cross-origin changes, from admins too", async () => {
    for (const user of [ADMIN, VIEWER]) {
      const res = await request("POST", "/api/maps", user, "https://evil.example");
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: "cross_origin_request_refused",
        message: expect.any(String),
      });
    }
    expect((await request("GET", "/api/maps", ADMIN, "https://evil.example")).status).toBe(200);
  });
});

describe("a temporary password (D-259)", () => {
  const REFUSAL = {
    error: "password_change_required",
    message: "Choose your own password before you go on.",
  };
  const marked = (user: CurrentUser): CurrentUser => ({ ...user, mustChangePassword: true });

  it("lets a session read who it is, and nothing else", async () => {
    for (const user of [ADMIN, PUBLISHER, VIEWER].map(marked)) {
      expect((await request("GET", "/api/me", user)).status).toBe(200);
      expect((await request("HEAD", "/api/me", user)).status).toBe(200);
    }
  });

  it("refuses every other route of the table, to admins too", async () => {
    const paths = REQUIREMENTS.map(
      ([method, path]) => [method, `/api${path}`.replace(/:\w+/g, ID)] as const,
    ).filter(([method, path]) => !(method === "GET" && path === "/api/me"));
    expect(paths.length).toBeGreaterThan(100);
    for (const user of [ADMIN, VIEWER].map(marked)) {
      for (const [method, path] of paths) {
        const res = await request(method, path, user, APP, async () => "manages");
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json(), `${method} ${path}`).toEqual(REFUSAL);
      }
    }
  });

  it("refuses what the table doesn't name with the same answer", async () => {
    for (const [method, path] of [
      ["GET", "/api/brand-new"],
      ["PATCH", "/api/me"],
      ["GET", "/api/me/storage"],
      ["GET", "/api/me/"],
      ["OPTIONS", "/api/me"],
    ] as const) {
      const res = await request(method, path, marked(ADMIN), APP);
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toEqual(REFUSAL);
    }
  });

  it("changes nothing for anyone else", async () => {
    expect(
      (await request("GET", "/api/users", { ...ADMIN, mustChangePassword: false })).status,
    ).toBe(200);
  });

  it("refuses their API key everywhere on /api, the MCP server included", async () => {
    const key = (user: CurrentUser): ResolvedApiKey => ({
      id: "k1",
      name: "Key",
      prefix: "karta_abc",
      access: "write",
      kind: "personal",
      mapId: null,
      expiresAt: null,
      user: { ...user, active: true },
    });
    const ask = (method: string, path: string, user: CurrentUser) => {
      const keys: Pick<ApiKeyService, "resolve"> = { resolve: async () => key(user) };
      const app = new Hono<AuthEnv>();
      app.use("*", keyGate(keys));
      app.all("*", (c) => c.json({ reached: c.var.user.id }));
      return app.request(path, {
        method,
        headers: { authorization: `Bearer karta_${"a".repeat(40)}` },
      });
    };
    for (const [method, path] of [
      ["GET", "/api/me"],
      ["GET", "/api/layers"],
      ["POST", "/api/maps"],
      ["POST", "/api/mcp"],
      ["GET", "/api/brand-new"],
    ] as const) {
      const res = await ask(method, path, marked(ADMIN));
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toEqual(REFUSAL);
    }
    expect((await ask("GET", "/api/me", ADMIN)).status).toBe(200);
  });
});
