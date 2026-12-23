import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type AuthEnv, type CurrentUser, guardApi, openToAnyUser } from "./guard.js";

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
const ID = "00000000-0000-4000-8000-000000000001";

function request(method: string, path: string, user: CurrentUser, origin?: string) {
  const app = new Hono<AuthEnv>();
  app.use(async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.use("*", guardApi(APP));
  app.all("*", (c) => c.json({ reached: true }));
  return app.request(path, { method, headers: origin ? { origin } : {} });
}

describe("who may change what (D-085)", () => {
  it("opens exactly the non-admin changes of the contract", () => {
    const open: [string, string][] = [
      ["POST", "/api/tile-tokens"],
      ["PATCH", "/api/me"],
      ["POST", "/api/api-keys"],
      ["POST", `/api/api-keys/${ID}/revoke`],
      ["POST", "/api/maps"],
      ["PUT", `/api/maps/${ID}`],
      ["PATCH", `/api/maps/${ID}`],
      ["DELETE", `/api/maps/${ID}`],
      ["POST", `/api/maps/${ID}/duplicate`],
      ["PUT", `/api/maps/${ID}/teams/${ID}`],
      ["DELETE", `/api/maps/${ID}/teams/${ID}`],
      ["POST", `/api/layers/${ID}/exports`],
      ["POST", `/api/layers/${ID}/exports/estimate`],
      ["POST", `/api/exports/${ID}/cancel`],
      ["DELETE", `/api/exports/${ID}`],
      ["POST", `/api/layers/${ID}/items`],
      ["PATCH", `/api/layers/${ID}/items/${ID}`],
      ["DELETE", `/api/layers/${ID}/items/${ID}`],
    ];
    for (const [method, path] of open) expect(openToAnyUser(method, path), path).toBe(true);
    const closed: [string, string][] = [
      ["POST", `/api/maps/${ID}/visibility`],
      ["POST", `/api/maps/${ID}/keys`],
      ["POST", "/api/layers"],
      ["PATCH", `/api/layers/${ID}`],
      ["PUT", `/api/layers/${ID}/permissions/${ID}`],
      ["POST", "/api/users"],
      ["PATCH", `/api/users/${ID}`],
      ["POST", "/api/teams"],
      ["PATCH", `/api/teams/${ID}`],
      ["DELETE", `/api/teams/${ID}`],
      ["PUT", `/api/teams/${ID}/members/${ID}`],
      ["DELETE", `/api/teams/${ID}/members/${ID}`],
      ["POST", "/api/basemaps"],
      ["POST", "/api/uploads"],
      ["DELETE", "/api/maps"],
      ["POST", `/api/maps/${ID}/duplicate/x`],
      ["PUT", `/api/maps/${ID}/teams`],
      ["POST", `/api/maps/${ID}/teams/${ID}`],
      ["PATCH", "/api/me/x"],
      ["POST", `/api/exports/${ID}/retry`],
      ["DELETE", "/api/exports"],
      ["PUT", `/api/layers/${ID}/items/${ID}`],
      ["DELETE", `/api/layers/${ID}/items`],
      ["POST", `/api/layers/${ID}/items/${ID}`],
    ];
    for (const [method, path] of closed) expect(openToAnyUser(method, path), path).toBe(false);
  });

  it("keeps some reads for admins", () => {
    for (const path of [
      "/api/jobs",
      `/api/jobs/${ID}`,
      "/api/uploads",
      "/api/uploads/settings",
      "/api/users",
      `/api/teams/${ID}/permissions`,
      "/api/sources/postgis",
      `/api/layers/${ID}/cache`,
      `/api/layers/${ID}/builds`,
      `/api/layers/${ID}/files`,
      `/api/layers/${ID}/permissions`,
      `/api/layers/${ID}/maps`,
      `/api/layers/${ID}/attributes/name/stats`,
      `/api/layers/${ID}/upload/download`,
      `/api/layers/${ID}/edits`,
    ]) {
      expect(openToAnyUser("GET", path), path).toBe(false);
    }
    for (const path of [
      "/api/me",
      "/api/layers",
      `/api/layers/${ID}`,
      `/api/layers/${ID}/styles`,
      "/api/maps",
      `/api/maps/${ID}`,
      "/api/api-keys",
      "/api/basemaps",
      "/api/sprite-sets",
      "/api/fonts",
      "/api/exports",
      `/api/exports/${ID}`,
      `/api/exports/${ID}/download`,
      `/api/layers/${ID}/items/${ID}`,
    ]) {
      expect(openToAnyUser("GET", path), path).toBe(true);
    }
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
