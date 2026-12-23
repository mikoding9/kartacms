/**
 * The audit log against PostgreSQL (D-145): the trail over a real route and
 * service, the list's filters, the table's grants, and the jobs trigger that
 * announces job changes on karta_jobs.
 */
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createRoleService } from "../roles/service.js";
import { roleRoutes } from "../routes/roles.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { type AuditService, createAuditService } from "./service.js";
import { auditTrail } from "./trail.js";

describe.skipIf(!adminUrl)("audit log (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let audit: AuditService;
  let admin: CurrentUser;
  let app: Hono;

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "30s");
    const owner = await testDb.query(
      "superuser",
      `insert into karta.users (name, email, role_id)
       select 'Ada', 'ada@example.test', id from karta.roles where is_admin order by created_at limit 1
       returning id, role_id`,
    );
    admin = {
      id: owner.rows[0].id,
      email: "ada@example.test",
      name: "Ada",
      roleId: owner.rows[0].role_id,
      roleName: "Admin",
      isAdmin: true,
    };
    audit = createAuditService(db);
    const api = new Hono<AuthEnv>();
    api.use("*", async (c, next) => {
      c.set("user", admin);
      await next();
    });
    api.use(
      "*",
      auditTrail(audit, () => {}),
    );
    api.route("/", roleRoutes(createRoleService(db)));
    app = new Hono();
    app.route("/api", api);
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const send = (path: string, method: string, body?: unknown) =>
    app.request(path, {
      method,
      ...(body
        ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
        : {}),
    });

  it("records creating, renaming and deleting a role, with its name", async () => {
    const created = await send("/api/roles", "POST", { name: "Editors" });
    expect(created.status).toBe(201);
    const { role } = (await created.json()) as { role: { id: string } };
    expect((await send(`/api/roles/${role.id}`, "PATCH", { name: "Writers" })).status).toBe(200);
    expect((await send(`/api/roles/${role.id}`, "DELETE")).status).toBe(204);
    // A failed change is not recorded.
    expect((await send(`/api/roles/${role.id}`, "DELETE")).status).toBe(404);

    const { events, total } = await audit.list({
      entityType: ["role"],
      sort: { field: "at", descending: false },
    });
    expect(total).toBe(3);
    expect(events.map((e) => [e.action, e.entityId, e.title, e.route, e.status])).toEqual([
      ["create", role.id, "Editors", "/api/roles", 201],
      ["update", role.id, "Writers", "/api/roles/:id", 200],
      ["delete", role.id, "Writers", "/api/roles/:id", 204],
    ]);
    expect(events[0]?.actor).toEqual({ id: admin.id, label: "ada@example.test" });
  });

  it("filters, searches and pages the list", async () => {
    await audit.recordSignIn(admin.id, "/api/auth/sign-in/email");
    const signIns = await audit.list({ action: ["sign_in"] });
    expect(signIns.events).toHaveLength(1);
    expect(signIns.events[0]).toMatchObject({
      entityType: "user",
      entityId: admin.id,
      title: "ada@example.test",
      route: "/api/auth/sign-in/email",
    });
    expect((await audit.list({ q: "WRIT" })).total).toBe(2);
    expect((await audit.list({ q: "100%" })).total).toBe(0);
    expect((await audit.list({ actor: [admin.id] })).total).toBe(4);
    const page = await audit.list({ limit: 2, offset: 1 });
    expect(page.events).toHaveLength(2);
    expect(page.total).toBe(4);
    // Newest first by default.
    expect((await audit.list({ limit: 1 })).events[0]?.action).toBe("sign_in");
  });

  it("is append-only for karta-app; the worker may delete old rows", async () => {
    await expect(db.$client.query("delete from karta.audit_events")).rejects.toThrow(
      /permission denied/,
    );
    await expect(db.$client.query("update karta.audit_events set title = 'x'")).rejects.toThrow(
      /permission denied/,
    );
    const worker = new pg.Client({ connectionString: testDb.urlFor("karta_worker") });
    await worker.connect();
    try {
      const deleted = await worker.query(
        "delete from karta.audit_events where at < now() - interval '1 day'",
      );
      expect(deleted.rowCount).toBe(0);
    } finally {
      await worker.end();
    }
  });

  it("announces job changes on karta_jobs, from any writer", async () => {
    const listener = new pg.Client({ connectionString: testDb.urlFor("karta_app") });
    await listener.connect();
    const payloads: Record<string, unknown>[] = [];
    listener.on("notification", (n) => payloads.push(JSON.parse(n.payload ?? "{}")));
    await listener.query("LISTEN karta_jobs");
    try {
      const inserted = await db.$client.query(
        `insert into karta.jobs (type, payload, created_by) values ('export', '{}', $1) returning id`,
        [admin.id],
      );
      const id = inserted.rows[0].id;
      await testDb.query(
        "karta_worker",
        "update karta.jobs set status = 'succeeded', progress = 1, finished_at = '2026-12-23T10:00:00Z' where id = $1",
        [id],
      );
      // Not a status, progress, error or end time: no notification.
      await testDb.query("superuser", "update karta.jobs set attempts = 2 where id = $1", [id]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(payloads).toEqual([
        {
          id,
          type: "export",
          status: "queued",
          progress: 0,
          createdBy: admin.id,
          layerId: null,
          uploadId: null,
          finishedAt: null,
        },
        {
          id,
          type: "export",
          status: "succeeded",
          progress: 1,
          createdBy: admin.id,
          layerId: null,
          uploadId: null,
          finishedAt: "2026-12-23T10:00:00.000Z",
        },
      ]);
    } finally {
      await listener.end();
    }
  });
});
