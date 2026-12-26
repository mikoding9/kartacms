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
import { teamRoutes } from "../routes/teams.js";
import { userRoutes } from "../routes/users.js";
import { createTeamService } from "../teams/service.js";
import { addPerson, addTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createUserService } from "../users/service.js";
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
    admin = await addPerson(testDb, "Ada", "admin");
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
    api.route("/", teamRoutes(createTeamService(db)));
    api.route(
      "/",
      userRoutes(
        createUserService(db, {
          audit: createAuditService(db),
          publicAppUrl: "http://karta.test",
          hashPassword: async (password) => password,
        }),
      ),
    );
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

  it("records creating, renaming and deleting a team, with its name", async () => {
    const created = await send("/api/teams", "POST", { name: "Editors" });
    expect(created.status).toBe(201);
    const { team } = (await created.json()) as { team: { id: string } };
    expect((await send(`/api/teams/${team.id}`, "PATCH", { name: "Writers" })).status).toBe(200);
    expect((await send(`/api/teams/${team.id}`, "DELETE")).status).toBe(204);
    // A failed change is not recorded.
    expect((await send(`/api/teams/${team.id}`, "DELETE")).status).toBe(404);

    const { events, total } = await audit.list({
      entityType: ["team"],
      sort: { field: "at", descending: false },
    });
    expect(total).toBe(3);
    expect(events.map((e) => [e.action, e.entityId, e.title, e.route, e.status])).toEqual([
      ["create", team.id, "Editors", "/api/teams", 201],
      ["update", team.id, "Writers", "/api/teams/:id", 200],
      ["delete", team.id, "Writers", "/api/teams/:id", 204],
    ]);
    expect(events[0]?.actor).toEqual({ id: admin.id, label: "ada@example.test" });
  });

  it("lists the events of a span of time: from its start, before its end", async () => {
    const { events } = await audit.list({ entityType: ["team"] });
    const first = new Date(events.at(-1)?.at ?? "");
    const last = new Date(events[0]?.at ?? "");
    const times = async (from?: Date, to?: Date) =>
      (await audit.list({ entityType: ["team"], from, to })).total;
    expect(await times(first)).toBe(events.length);
    expect(await times(new Date(last.getTime() + 1000))).toBe(0);
    expect(await times(undefined, new Date(first.getTime() - 1000))).toBe(0);
    expect(await times(first, new Date(last.getTime() + 1000))).toBe(events.length);
  });

  it("records who joined and left a team, with their name", async () => {
    const team = await addTeam(testDb, "Forestry");
    const other = await addTeam(testDb, "Roads");
    const fay = await addPerson(testDb, "Fay", "viewer");
    const member = `/api/teams/${team.id}/members/${fay.id}`;
    expect((await send(member, "PUT")).status).toBe(200);
    // Already in the team: nothing changed, nothing to record.
    expect((await send(member, "PUT")).status).toBe(200);
    expect((await send(member, "DELETE")).status).toBe(204);
    expect((await send(member, "DELETE")).status).toBe(204);
    await send(member, "PUT");
    const patched = await send(`/api/users/${fay.id}`, "PATCH", {
      role: "editor",
      teamIds: [other.id],
    });
    expect(patched.status).toBe(200);

    const joined = await audit.list({ action: ["add_member", "remove_member"] });
    expect(joined.events.map((e) => e.action)).toEqual([
      "add_member",
      "remove_member",
      "add_member",
    ]);
    expect(joined.events[1]).toMatchObject({
      entityType: "team",
      entityId: team.id,
      title: "Forestry",
      details: { member: { id: fay.id, name: "Fay", email: "fay@example.test" } },
    });
    const { events } = await audit.list({ entityType: ["user"], action: ["update"] });
    expect(events[0]).toMatchObject({
      entityId: fay.id,
      title: "Fay",
      details: {
        role: { from: "viewer", to: "editor" },
        teamsAdded: [other],
        teamsRemoved: [team],
      },
    });
    await testDb.query("superuser", "delete from karta.audit_events where title <> all($1)", [
      ["Editors", "Writers"],
    ]);
  });

  it("names who was in a deleted team", async () => {
    const team = await addTeam(testDb, "Dissolved");
    const gus = await addPerson(testDb, "Gus", "viewer", [team]);
    const abe = await addPerson(testDb, "Abe", "viewer", [team]);
    expect((await send(`/api/teams/${team.id}`, "DELETE")).status).toBe(204);
    const { events } = await audit.list({ action: ["delete"], q: "Dissolved" });
    expect(events).toMatchObject([
      {
        entityType: "team",
        entityId: team.id,
        details: {
          members: [
            { id: abe.id, name: "Abe", email: "abe@example.test" },
            { id: gus.id, name: "Gus", email: "gus@example.test" },
          ],
        },
      },
    ]);
    await testDb.query("superuser", "delete from karta.audit_events where title = 'Dissolved'");
  });

  it("records what single sign-on changed, with the provider as the actor", async () => {
    const ivy = await addPerson(testDb, "Ivy", "editor");
    const details = {
      role: { from: "viewer", to: "editor" },
      teamsAdded: [{ id: "t", name: "T" }],
    };
    await audit.recordSignOnChange(ivy.id, "update", details);
    const { events } = await audit.list({ entityType: ["user"], q: "Ivy" });
    expect(events).toMatchObject([
      {
        actor: { id: null, label: "Single sign-on" },
        action: "update",
        entityId: ivy.id,
        title: "Ivy",
        details: { via: "single_sign_on", ...details },
      },
    ]);
    await testDb.query("superuser", "delete from karta.audit_events where title = 'Ivy'");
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
