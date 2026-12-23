import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuditFilter, AuditService } from "../audit/service.js";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { auditRoutes } from "./audit.js";

const ADMIN: CurrentUser = {
  id: "admin-1",
  email: "a@example.test",
  name: "A",
  roleId: "r1",
  roleName: "Admin",
  isAdmin: true,
};
const EDITOR: CurrentUser = { ...ADMIN, id: "editor-1", roleName: "Editor", isAdmin: false };
const ACTOR = "22222222-2222-4222-8222-222222222222";

const filters: AuditFilter[] = [];
const audit = {
  list: async (filter: AuditFilter = {}) => {
    filters.push(filter);
    return { events: [], total: 7 };
  },
} as unknown as AuditService;

function get(path: string, user: CurrentUser = ADMIN, service: AuditService | null = audit) {
  const app = new Hono<AuthEnv>();
  app.use(async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route("/api", auditRoutes(service ?? undefined));
  return app.request(path);
}

describe("GET /api/audit (D-145)", () => {
  it("is for admins only", async () => {
    expect((await get("/api/audit", EDITOR)).status).toBe(403);
  });

  it("passes the list query on, with several values per filter", async () => {
    filters.length = 0;
    const res = await get(
      `/api/audit?action=create,delete&entity_type=layer&actor=${ACTOR}&q=%20roads%20&sort=at&limit=10&offset=20`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ events: [], total: 7 });
    expect(filters).toEqual([
      {
        action: ["create", "delete"],
        entityType: ["layer"],
        actor: [ACTOR],
        q: "roads",
        sort: { field: "at", descending: false },
        limit: 10,
        offset: 20,
      },
    ]);
  });

  it.each(["?sort=title", "?action=Create", "?actor=nobody", "?limit=0", "?unknown=1"])(
    "refuses %s",
    async (query) => {
      const res = await get(`/api/audit${query}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_query" });
    },
  );

  it("answers an empty list without an audit service", async () => {
    const res = await get("/api/audit", ADMIN, null);
    expect(await res.json()).toEqual({ events: [], total: 0 });
  });
});
