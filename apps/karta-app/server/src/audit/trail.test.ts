import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import type { AuditEntry, AuditService } from "./service.js";
import { auditTrail, describeChange, idAndTitle, paramsOf } from "./trail.js";

const ADMIN: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "ada@example.test",
  name: "Ada",
  role: "admin",
  isAdmin: true,
  teams: [],
};

describe("describeChange (D-145)", () => {
  it.each([
    ["POST", "/api/layers", "create", "layer", null, null],
    ["PATCH", "/api/layers/:id", "update", "layer", "id", null],
    ["DELETE", "/api/layers/:id", "delete", "layer", "id", null],
    ["POST", "/api/layers/:id/refresh", "refresh", "layer", "id", null],
    ["POST", "/api/layers/:id/styles", "create", "style", null, "layer"],
    ["DELETE", "/api/layers/:id/styles/:styleId", "delete", "style", "styleId", "layer"],
    ["POST", "/api/layers/:id/styles/:styleId/default", "set_default", "style", "styleId", "layer"],
    ["PUT", "/api/layers/:id/thumbnail", "set_thumbnail", "layer", "id", null],
    ["DELETE", "/api/layers/:id/cache", "purge_cache", "layer", "id", null],
    ["PATCH", "/api/layers/:id/remote", "update", "layer", "id", null],
    ["POST", "/api/layers/remote", "create", "layer", null, null],
    ["PUT", "/api/layers/:id/permissions/:teamId", "update", "permission", "teamId", "layer"],
    ["PUT", "/api/maps/:id/teams/:teamId", "update", "map_access", "teamId", "map"],
    ["POST", "/api/maps/:id/keys", "create", "api_key", null, "map"],
    ["POST", "/api/maps/:id/duplicate", "duplicate", "map", "id", null],
    ["POST", "/api/api-keys/:id/revoke", "revoke", "api_key", "id", null],
    ["POST", "/api/jobs/:id/cancel", "cancel", "job", "id", null],
    ["PATCH", "/api/layers/:id/items/:fid", "update", "feature", "fid", "layer"],
    [
      "POST",
      "/api/layers/:id/attachment-imports/:iid/start",
      "start",
      "attachment_import",
      "iid",
      "layer",
    ],
    ["PATCH", "/api/sprite-sets/:id/icons/:iconId", "update", "icon", "iconId", "sprite_set"],
    ["PATCH", "/api/settings/catalogue", "update", "settings", null, null],
    ["PATCH", "/api/me", "update", "user", null, null],
  ])("%s %s → %s %s", (method, route, action, entityType, idParam, parentType) => {
    const described = describeChange(method, route);
    expect(described).toMatchObject({ action, entityType, idParam });
    expect(described?.parent?.entityType ?? null).toBe(parentType);
  });

  it.each([
    ["POST", "/api/tile-tokens"],
    ["POST", "/api/settings/catalogue/images/logo"],
    ["POST", "/api/uploads/:id/parts"],
    ["POST", "/api/layers/:id/exports/estimate"],
    ["POST", "/api/basemaps/check"],
    ["POST", "/api/remote/probe"],
    ["GET", "/api/layers"],
  ])("leaves out %s %s, which changes nothing", (method, route) => {
    expect(describeChange(method, route)).toBeNull();
  });
});

describe("paramsOf and idAndTitle", () => {
  it("reads parameters from the path", () => {
    expect(paramsOf("/api/layers/:id/styles/:styleId", "/api/layers/a/styles/b%20c")).toEqual({
      id: "a",
      styleId: "b c",
    });
  });

  it("finds the id and title of the object an answer carries", () => {
    expect(idAndTitle({ layer: { id: "l1", title: "Roads" } })).toEqual({
      id: "l1",
      title: "Roads",
    });
    expect(idAndTitle({ id: "r1", name: "Editors" })).toEqual({ id: "r1", title: "Editors" });
    // An API key's secret sits beside the key: only the key's id and name are read.
    expect(idAndTitle({ key: { id: "k1", name: "QGIS" }, secret: "karta_x_y" })).toEqual({
      id: "k1",
      title: "QGIS",
    });
    expect(idAndTitle([{ id: "x" }])).toEqual({ id: null, title: null });
  });
});

function fakeAudit(titles: Record<string, string> = {}) {
  const entries: AuditEntry[] = [];
  const service: AuditService = {
    async record(entry) {
      entries.push(entry);
    },
    async recordPassword() {},
    async recordSignIn() {},
    async recordSignOnChange() {},
    async titleOf(_type, id) {
      return titles[id] ?? null;
    },
    async list() {
      return { events: [], total: 0 };
    },
  };
  return { entries, service };
}

/** /api the way api.ts builds it: the guard sets the user, then the trail, then sub-apps. */
function appWith(audit: AuditService, logged: string[] = []) {
  const sub = new Hono<AuthEnv>();
  sub.post("/layers", (c) => c.json({ layer: { id: "l-new", title: "Rivers" } }, 201));
  sub.patch("/layers/:id", (c) => c.json({ layer: { id: c.req.param("id") } }));
  sub.delete("/layers/:id", (c) => c.body(null, 204));
  sub.post("/layers/:id/refresh", (c) => {
    c.set("audit", { details: { columns: 3 } });
    return c.json({ ok: true });
  });
  sub.post("/layers/:id/fail", (c) => c.json({ error: "nope" }, 409));
  sub.post("/quiet", (c) => {
    c.set("audit", false);
    return c.json({ ok: true });
  });
  sub.post("/tile-tokens", (c) => c.json({ token: "t" }));
  sub.patch("/me", (c) => c.json({ user: { id: ADMIN.id, email: ADMIN.email } }));
  const api = new Hono<AuthEnv>();
  api.use("*", async (c, next) => {
    c.set("user", ADMIN);
    await next();
  });
  api.use(
    "*",
    auditTrail(audit, (m) => logged.push(m)),
  );
  api.route("/", sub);
  const app = new Hono();
  app.route("/api", api);
  return app;
}

describe("auditTrail (D-145)", () => {
  it("records a create with the id and title from the answer", async () => {
    const { entries, service } = fakeAudit();
    const res = await appWith(service).request("/api/layers", { method: "POST" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ layer: { id: "l-new", title: "Rivers" } });
    expect(entries).toEqual([
      {
        actorId: ADMIN.id,
        actorLabel: "ada@example.test",
        action: "create",
        entityType: "layer",
        entityId: "l-new",
        title: "Rivers",
        method: "POST",
        route: "/api/layers",
        status: 201,
        details: null,
      },
    ]);
  });

  it("looks up the title of an update, and of a delete before it happens", async () => {
    const { entries, service } = fakeAudit({ "l-1": "Roads" });
    const app = appWith(service);
    await app.request("/api/layers/l-1", { method: "PATCH" });
    await app.request("/api/layers/l-1", { method: "DELETE" });
    expect(entries.map((e) => [e.action, e.entityId, e.title, e.route])).toEqual([
      ["update", "l-1", "Roads", "/api/layers/:id"],
      ["delete", "l-1", "Roads", "/api/layers/:id"],
    ]);
  });

  it("takes details a handler adds, and leaves out what it opts out of", async () => {
    const { entries, service } = fakeAudit();
    const app = appWith(service);
    await app.request("/api/layers/l-2/refresh", { method: "POST" });
    await app.request("/api/quiet", { method: "POST" });
    await app.request("/api/tile-tokens", { method: "POST" });
    await app.request("/api/layers/l-2", { method: "GET" });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "refresh",
      entityType: "layer",
      entityId: "l-2",
      details: { columns: 3 },
    });
  });

  it("records nothing for a failed request", async () => {
    const { entries, service } = fakeAudit();
    const res = await appWith(service).request("/api/layers/l-3/fail", { method: "POST" });
    expect(res.status).toBe(409);
    expect(entries).toEqual([]);
  });

  it("records the signed-in user's own account changes against them", async () => {
    const { entries, service } = fakeAudit();
    await appWith(service).request("/api/me", { method: "PATCH" });
    expect(entries[0]).toMatchObject({ entityType: "user", entityId: ADMIN.id });
  });

  it("never fails the request when recording fails", async () => {
    const { service } = fakeAudit();
    service.record = async () => {
      throw new Error("database is down");
    };
    const logged: string[] = [];
    const res = await appWith(service, logged).request("/api/layers", { method: "POST" });
    expect(res.status).toBe(201);
    expect(logged).toEqual(["audit: could not record POST /api/layers: database is down"]);
  });
});
