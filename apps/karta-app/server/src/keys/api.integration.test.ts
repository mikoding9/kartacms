/**
 * API keys on /api (D-172, D-173), over PostgreSQL: which credential counts,
 * when a key stops, and that no key opens data to others or outlives itself.
 * Which route takes which key is the matrix's (auth/matrix.integration.test.ts).
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import type { UserRole } from "../auth/roles.js";
import { CATALOG_CHANNEL } from "../catalog/notify.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createRateLimits } from "../net/rate-limit.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import type { KeyAccess } from "./use.js";

const DAY = 86_400_000;
const RULE = { attr: "region", op: "eq", value: "West" };

describe.skipIf(!adminUrl)("API keys on /api (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let team: TestTeam;
  let admin: CurrentUser;
  let publisher: CurrentUser;
  /** A write key of each, for a day. */
  let adminKey: string;
  let publisherKey: string;

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;

  const newKey = async (
    user: CurrentUser,
    access: KeyAccess = "write",
    expiresAt = new Date(Date.now() + DAY),
  ) => (await api.apiKeys.createPersonalKey({ name: "Robot", access, expiresAt }, user.id)).secret;

  const newPerson = (role: UserRole, teams: TestTeam[] = []) =>
    addPerson(testDb, `P${randomUUID()}`, role, teams);

  interface Sent {
    key?: string;
    session?: CurrentUser;
    headers?: Record<string, string>;
    app?: Hono;
  }
  async function send(method: string, path: string, body: unknown, from: Sent) {
    const headers = new Headers(from.headers);
    if (from.key) headers.set("authorization", `Bearer ${from.key}`);
    if (from.session) {
      headers.set("x-test-user", from.session.id);
      if (!headers.has("origin")) headers.set("origin", TEST_APP_URL);
    }
    if (body !== undefined) headers.set("content-type", "application/json");
    const res = await (from.app ?? api.app).request(`/api${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: answers of many routes.
    const json = (text ? JSON.parse(text) : undefined) as any;
    return { status: res.status, json, headers: res.headers };
  }
  /** The status, or the error's code. */
  const answer = async (method: string, path: string, body: unknown, from: Sent) => {
    const { status, json } = await send(method, path, body, from);
    return status < 400 ? status : (json.error as string);
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    team = await addTeam(testDb, "Field team");
    await sql("update karta.teams set can_make_public = true");
    admin = await addPerson(testDb, "Ada", "admin");
    publisher = await addPerson(testDb, "Pia", "publisher", [team]);
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
    adminKey = await newKey(admin);
    publisherKey = await newKey(publisher);
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  // --- Which credential counts. ---

  describe("a request with a key", () => {
    it("is the key's user, whatever session comes with it", async () => {
      const viewer = await newPerson("viewer");
      const key = await newKey(viewer, "read");
      const { json } = await send("GET", "/me", undefined, { key, session: admin });
      expect(json.user.id).toBe(viewer.id);
      expect(await answer("GET", "/users", undefined, { key, session: admin })).toBe(
        "key_not_allowed",
      );
    });

    it("never falls back to the session when the key is bad", async () => {
      for (const key of ["karta_", "karta_nonsense", "KARTA_x", `${adminKey}x`, `${adminKey} x`]) {
        const { status, json, headers } = await send("GET", "/me", undefined, {
          key,
          session: admin,
        });
        expect(status, key).toBe(401);
        expect(json.error, key).toBe("invalid_api_key");
        expect(headers.get("www-authenticate")).toContain("Bearer");
      }
    });

    it("is refused when the key comes in any other way, and never falls back to the session", async () => {
      const basic = (text: string) => `Basic ${Buffer.from(text).toString("base64")}`;
      for (const authorization of [
        adminKey,
        `Token ${adminKey}`,
        `Basic ${adminKey}`,
        basic(`${adminKey}:`),
        basic(`user:${adminKey}`),
        `Bearer "${adminKey}"`,
        `Bearer ${adminKey}, Bearer ${adminKey}`,
        `Basic eDp5, Bearer ${adminKey}`,
        `Bearer x, Bearer ${adminKey}`,
        `Bearer Bearer ${adminKey}`,
        `Bearer:${adminKey}`,
      ]) {
        const from = { session: admin, headers: { authorization } };
        expect(await answer("GET", "/me", undefined, from), authorization).toBe("invalid_api_key");
      }
      // Anything else in the header is not ours to judge.
      const proxy = `Basic ${Buffer.from("karta_admin:pw karta_").toString("base64")}`;
      for (const authorization of ["Basic eDp5", "Bearer something", proxy]) {
        const from = { session: admin, headers: { authorization } };
        expect(await answer("GET", "/me", undefined, from), authorization).toBe(200);
      }
      const spaced = { headers: { authorization: `bearer  ${adminKey} ` } };
      expect(await answer("GET", "/me", undefined, spaced)).toBe(200);
    });

    it("is named in GET /me, without its id", async () => {
      const { json } = await send("GET", "/me", undefined, { key: adminKey });
      expect(json.user.key).toEqual({
        name: "Robot",
        prefix: expect.any(String),
        access: "write",
        expiresAt: expect.any(String),
      });
      expect((await send("GET", "/me", undefined, { session: admin })).json.user.key).toBeNull();
    });

    it("reads how much room its own person has left (D-264)", async () => {
      const bySession = await send("GET", "/me/storage", undefined, { session: publisher });
      const byKey = await send("GET", "/me/storage", undefined, { key: publisherKey });
      expect(byKey.status).toBe(200);
      // Exactly what its person sees signed in, and nothing of anyone else.
      expect(byKey.json).toEqual(bySession.json);
      expect(Object.keys(byKey.json).sort()).toEqual(["limit", "unused", "unusedDays", "used"]);
      // The rest of the account stays closed.
      expect(await answer("PATCH", "/me", { name: "X" }, { key: publisherKey })).toBe(
        "key_not_allowed",
      );
    });

    it("needs no Origin, and minds none", async () => {
      const map = (from: Sent) => answer("POST", "/maps", { title: "By key" }, from);
      const elsewhere = { origin: "https://elsewhere.example" };
      expect(await map({ key: publisherKey })).toBe(201);
      expect(await map({ key: publisherKey, headers: elsewhere })).toBe(201);
      expect(await map({ session: publisher, headers: elsewhere })).toBe(
        "cross_origin_request_refused",
      );
    });

    it("is refused with the key in the address, on every route", async () => {
      for (const path of ["/me", "/health", "/openapi.json", "/auth/get-session", "/nothing"]) {
        for (const from of [{}, { session: admin }, { key: adminKey }]) {
          const got = await send("GET", `${path}?api_key=${adminKey}`, undefined, from);
          expect([got.status, got.json.error], path).toEqual([400, "api_key_in_url"]);
          expect(JSON.stringify(got.json)).not.toContain(adminKey);
        }
      }
    });

    it("reaches no route that the guard's table doesn't open", async () => {
      for (const path of ["/auth/get-session", "/invitations/x"]) {
        expect(await answer("GET", path, undefined, { key: adminKey }), path).toBe(
          "key_not_allowed",
        );
      }
      for (const [method, path] of [
        ["GET", "/nothing"],
        ["GET", "/maps/x/keys/y"],
        ["OPTIONS", "/me"],
      ] as const) {
        expect(await answer(method, path, undefined, { key: adminKey }), path).toBe(
          "route_not_found",
        );
      }
      const head = await api.app.request("/api/me", {
        method: "HEAD",
        headers: { authorization: `Bearer ${adminKey}` },
      });
      expect(head.status).toBe(200);
    });
  });

  // --- When a key stops, and what it is worth. ---

  describe("each request looks again", () => {
    const me = (key: string, app?: Hono) =>
      send("GET", "/me", undefined, app ? { key, app } : { key });

    it("refuses revoked, expired and unknown keys, and those of people disabled or gone, alike", async () => {
      const messages = new Set<string>();
      const refused = async (key: string, app?: Hono) => {
        const { status, json } = await me(key, app);
        expect([status, json.error]).toEqual([401, "invalid_api_key"]);
        messages.add(json.message);
      };
      const revoked = await newKey(publisher);
      expect((await me(revoked)).status).toBe(200);
      const [{ id }] = await sql(
        "select id from karta.api_keys where user_id = $1 order by created_at desc limit 1",
        [publisher.id],
      );
      expect(
        await answer("POST", `/api-keys/${id}/revoke`, undefined, { session: publisher }),
      ).toBe(200);
      await refused(revoked);

      const later = testApi(db, { now: () => new Date(Date.now() + 2 * DAY) });
      await refused(publisherKey, later.app as Hono);

      const person = await newPerson("publisher", [team]);
      const key = await newKey(person);
      expect((await me(key)).status).toBe(200);
      await sql("update karta.users set status = 'disabled' where id = $1", [person.id]);
      await refused(key);
      await sql("update karta.users set status = 'active' where id = $1", [person.id]);
      expect((await me(key)).status).toBe(200);
      await sql("delete from karta.users where id = $1", [person.id]);
      await refused(key);
      await refused(`karta_${"a".repeat(key.length - 6)}`);
      expect(messages.size).toBe(1);
    });

    it("follows a changed role and team at once", async () => {
      const person = await newPerson("publisher", [team]);
      const key = await newKey(person);
      const { id } = await addUploadLayer(testDb);
      await givePermission(testDb, team.id, id, ["read", "manage"]);
      const rename = () => answer("PATCH", `/layers/${id}`, { title: "Renamed" }, { key });
      expect(await rename()).toBe(200);
      await sql("update karta.users set role = 'viewer' where id = $1", [person.id]);
      expect(await rename()).toBe("manage_required");
      await sql("update karta.users set role = 'publisher' where id = $1", [person.id]);
      expect(await rename()).toBe(200);
      await sql("delete from karta.team_members where user_id = $1", [person.id]);
      expect(await rename()).toBe("layer_not_found");
    });

    it("limits bad keys per address, apart from sign-ins, and never a good one", async () => {
      const limited = testApi(db, { rateLimits: createRateLimits() }).app as Hono;
      const from = (address: string, key: string) =>
        send("GET", "/me", undefined, {
          key,
          app: limited,
          headers: { "x-test-address": address },
        });
      for (let i = 0; i < 10; i++) {
        expect((await from("198.51.100.1", "karta_wrong")).status).toBe(401);
        expect((await from("198.51.100.1", publisherKey)).status).toBe(200);
      }
      const over = await from("198.51.100.1", "karta_wrong");
      expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await from("198.51.100.1", publisherKey)).status).toBe(200);
      expect((await from("198.51.100.2", "karta_wrong")).status).toBe(401);
      const signIn = () =>
        send(
          "POST",
          "/auth/sign-in/email",
          {},
          { app: limited, headers: { "x-test-address": "198.51.100.1" } },
        );
      for (let i = 0; i < 10; i++) expect((await signIn()).status).toBe(200);
      expect((await signIn()).status).toBe(429);
    });
  });

  it("a password reset revokes the person's write keys, and tells the catalog", async () => {
    const person = await newPerson("publisher", [team]);
    const [read, write, others] = [
      await newKey(person, "read"),
      await newKey(person),
      await newKey(publisher),
    ];
    const me = (key: string) => answer("GET", "/me", undefined, { key });
    const link = await send("POST", `/users/${person.id}/link`, undefined, { session: admin });
    const token = (link.json.link.url as string).split("/").at(-1);
    expect(await me(write)).toBe(200);

    const told: string[] = [];
    const listener = await db.$client.connect();
    try {
      listener.on("notification", (n) => told.push(n.payload ?? ""));
      await listener.query(`listen ${CATALOG_CHANNEL}`);
      const path = `/invitations/${token}`;
      expect(await answer("POST", path, { password: "short" }, {})).toBe("invalid_body");
      expect(await me(write)).toBe(200);
      expect(await answer("POST", path, { password: "a long enough password" }, {})).toBe(204);
      expect(await me(write)).toBe("invalid_api_key");
      expect([await me(read), await me(others)]).toEqual([200, 200]);
      const [{ id }] = await sql(
        "select id from karta.api_keys where user_id = $1 and access = 'write'",
        [person.id],
      );
      await vi.waitFor(() => expect(told.some((t) => t.includes(id))).toBe(true));
    } finally {
      listener.release(true);
    }
  });

  it("an admin's key sees no more of a remote source than others do", async () => {
    const source = {
      title: "Aerial",
      protocol: "xyz",
      url: "https://tiles.example/hidden/{z}/{x}/{y}.png",
    };
    const made = await send("POST", "/layers/remote", source, { session: admin });
    expect(made.status).toBe(201);
    const { id } = made.json.layer;
    // Proxied with rules, as it is made where the source can be reached.
    await sql(
      `update karta.remote_sources set proxy = true, header_rules = $2, query_rules = $2
       where layer_id = $1`,
      [id, JSON.stringify([{ name: "X-Hidden", value: "hidden" }])],
    );
    const styles = await send("GET", `/layers/${id}/styles`, undefined, { session: admin });
    const styleId = styles.json.styles[0].id;
    const map = await send(
      "POST",
      "/maps",
      { title: "With it", layerIds: [id] },
      { session: admin },
    );
    const answers: [string, string, unknown][] = [
      ["GET", "/layers", undefined],
      ["GET", `/layers/${id}`, undefined],
      ["PATCH", `/layers/${id}`, { title: "Aerial 2" }],
      ["GET", `/layers/${id}/styles`, undefined],
      ["GET", `/layers/${id}/styles/${styleId}`, undefined],
      ["POST", `/layers/${id}/styles/${styleId}/default`, undefined],
      ["GET", `/layers/${id}/maps`, undefined],
      ["GET", "/maps", undefined],
      ["GET", `/maps/${map.json.map.id}`, undefined],
      ["GET", "/jobs", undefined],
    ];
    for (const [method, path, body] of answers) {
      const { status, json } = await send(method, path, body, { key: adminKey });
      expect(status, `${method} ${path}`).toBe(200);
      expect(JSON.stringify(json).toLowerCase(), `${method} ${path}`).not.toContain("hidden");
    }
    const byKey = await send("GET", `/layers/${id}`, undefined, { key: adminKey });
    expect(byKey.json.layer.remote).toEqual({ protocol: "xyz", proxy: true });
    const bySession = await send("GET", `/layers/${id}`, undefined, { session: admin });
    expect(bySession.json.layer.remote).toMatchObject({ url: source.url });
  });

  // --- Making keys. ---

  describe("making a key", () => {
    const make = (body: object) =>
      answer("POST", "/api-keys", { name: "K", ...body }, { session: publisher });
    const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

    it("gives a key that writes an expiry within a year", async () => {
      expect(await make({ access: "write" })).toBe("expiry_required");
      expect(await make({ access: "write", expiresAt: null })).toBe("expiry_required");
      expect(await make({ access: "write", expiresAt: inDays(366.01) })).toBe("expiry_too_late");
      expect(await make({ access: "write", expiresAt: inDays(3660) })).toBe("expiry_too_late");
      expect(await make({ access: "write", expiresAt: inDays(-1) })).toBe("invalid_body");
      expect(await make({ access: "write", expiresAt: inDays(365.9) })).toBe(201);
      expect(await make({ access: "admin", expiresAt: inDays(1) })).toBe("invalid_body");
    });

    it("lets a key that reads have none, and is what a key is by default", async () => {
      const { status, json } = await send(
        "POST",
        "/api-keys",
        { name: "K" },
        { session: publisher },
      );
      expect([status, json.key.access, json.key.expiresAt]).toEqual([201, "read", null]);
      expect(await make({ access: "read", expiresAt: inDays(1000) })).toBe(201);
    });

    it("never makes a map key that writes, in the database either", async () => {
      const { json } = await send("POST", "/maps", { title: "M" }, { session: admin });
      const keys = `/maps/${json.map.id}/keys`;
      const body = { name: "Site", access: "write", expiresAt: inDays(1) };
      expect(await answer("POST", keys, body, { session: admin })).toBe("invalid_body");
      const made = await send("POST", keys, { name: "Site" }, { session: admin });
      expect(made.json.key.access).toBe("read");
      await expect(
        sql("update karta.api_keys set access = 'write', expires_at = now() where map_id = $1", [
          json.map.id,
        ]),
      ).rejects.toThrow("api_keys_write");
      await expect(
        sql(
          `insert into karta.api_keys (name, kind, user_id, prefix, key_hash, access)
           values ('x', 'personal', $1, 'x', 'x', 'write')`,
          [admin.id],
        ),
      ).rejects.toThrow("api_keys_write");
    });
  });

  it("keeps the key's name and prefix in the audit log after the key is gone (D-173)", async () => {
    const key = await newKey(publisher);
    const map = await send("POST", "/maps", { title: "Logged" }, { key });
    const other = await send("POST", "/maps", { title: "Logged too" }, { session: publisher });
    const [{ prefix }] = await sql(
      "select prefix from karta.api_keys where user_id = $1 order by created_at desc limit 1",
      [publisher.id],
    );
    await sql("delete from karta.api_keys where prefix = $1", [prefix]);
    await vi.waitFor(async () => {
      const { json } = await send("GET", "/audit?entityType=map", undefined, { session: admin });
      const of = (id: string) => json.events.find((e: { entityId: string }) => e.entityId === id);
      expect(of(map.json.map.id)).toMatchObject({
        actor: { id: publisher.id },
        key: { name: "Robot", prefix },
      });
      expect(of(other.json.map.id)).toMatchObject({ key: null });
    });
  });

  // --- No key opens data to others. ---

  /** A layer the team manages; with `rule`, one of whose teams has a row rule. */
  async function newLayer({ rule = false, visibility = "private" } = {}): Promise<string> {
    const { id } = await addUploadLayer(testDb);
    await givePermission(testDb, team.id, id, ["read", "manage"]);
    if (rule) {
      const ruled = await addTeam(testDb, `Ruled ${randomUUID()}`);
      await givePermission(testDb, ruled.id, id, ["read"], RULE);
    }
    await sql("update karta.layers set visibility = $2::karta.visibility where id = $1", [
      id,
      visibility,
    ]);
    return id;
  }
  const rulesOf = async (id: string) =>
    (
      await sql("select 1 from karta.permissions where layer_id = $1 and row_filter is not null", [
        id,
      ])
    ).length;

  describe("a layer", () => {
    it("is never made public or private, and nothing else in that change is done", async () => {
      const id = await newLayer();
      for (const key of [adminKey, publisherKey]) {
        for (const visibility of ["public", "private"]) {
          const change = { title: "Changed", visibility };
          expect(await answer("PATCH", `/layers/${id}`, change, { key })).toBe("key_not_allowed");
        }
      }
      const [row] = await sql("select title, visibility from karta.layers where id = $1", [id]);
      expect(row.visibility).toBe("private");
      expect(row.title).not.toBe("Changed");
      const change = { title: "Changed", visibility: "public" };
      expect(await answer("PATCH", `/layers/${id}`, change, { session: publisher })).toBe(200);
    });

    it("keeps its row rules: cached, published, refreshed or deleted", async () => {
      const id = await newLayer({ rule: true });
      const [{ source_table }] = await sql("select source_table from karta.layers where id = $1", [
        id,
      ]);
      const calls: [string, string, unknown][] = [
        ["PATCH", `/layers/${id}`, { mode: "cached" }],
        ["PATCH", `/layers/${id}`, { mode: "cached", dropRowRules: true }],
        ["PATCH", `/layers/${id}`, { title: "T", dropRowRules: true }],
        ["PATCH", `/layers/${id}`, { title: "T", wholeLayerRead: [team.id] }],
        ["POST", `/layers/${id}/publish`, {}],
        ["POST", `/layers/${id}/publish`, { dropRowRules: true }],
        ["DELETE", `/layers/${id}`, undefined],
      ];
      for (const [method, path, body] of calls) {
        const what = `${method} ${JSON.stringify(body)}`;
        expect(await answer(method, path, body, { key: adminKey }), what).toBe("key_not_allowed");
      }
      // The column the rule uses goes: only a refresh that removes the rule would fit.
      await testDb.query(
        "karta_worker",
        `alter table karta_data.${source_table} drop column region`,
      );
      const refresh = { allowDroppedColumns: true };
      const path = `/layers/${id}/refresh`;
      expect(await answer("POST", path, refresh, { key: adminKey })).toBe("key_not_allowed");
      expect(await answer("POST", path, refresh, { key: publisherKey })).toBe(
        "row_rule_admin_only",
      );
      expect(await rulesOf(id)).toBe(1);
      expect(await answer("POST", path, refresh, { session: admin })).toBe(200);
      expect(await rulesOf(id)).toBe(0);
      // Without a rule all of it is the key's to do.
      expect(await answer("PATCH", `/layers/${id}`, { mode: "cached" }, { key: adminKey })).toBe(
        200,
      );
      expect(await answer("DELETE", `/layers/${id}`, undefined, { key: adminKey })).toBe(200);
    });

    it("is replaced without removing a row rule, when a failed replace is retried too", async () => {
      const id = await newLayer({ rule: true });
      const upload = {
        filename: "new.geojson",
        size: 10,
        contentType: "application/geo+json",
      };
      const { json } = await send("POST", "/uploads", upload, { key: adminKey });
      const [{ storage_key }] = await sql("select storage_key from karta.uploads where id = $1", [
        json.upload.id,
      ]);
      api.storage.objects.set(storage_key, 10);
      const complete = { replaceLayerId: id, allowDroppedColumns: true };
      const done = await send("POST", `/uploads/${json.upload.id}/complete`, complete, {
        key: adminKey,
      });
      expect(done.status).toBe(200);
      const payload = async (job: string) =>
        (await sql("select payload from karta.jobs where id = $1", [job]))[0].payload;
      expect(await payload(done.json.job.id)).toMatchObject({ keep_row_rules: true });

      // An admin's own replace, which may remove rules, fails; the key retries it.
      await sql(
        `update karta.jobs set status = 'failed', finished_at = now(),
           payload = payload - 'keep_row_rules' where id = $1`,
        [done.json.job.id],
      );
      const retry = `/jobs/${done.json.job.id}/retry`;
      const retried = await send("POST", retry, undefined, { key: adminKey });
      expect(retried.status).toBeLessThan(400);
      expect(await payload(retried.json.job.id)).toMatchObject({ keep_row_rules: true });
    });
  });

  describe("a map", () => {
    const get = async (id: string) =>
      (await send("GET", `/maps/${id}`, undefined, { session: admin })).json.map;
    /** Saves the map as it is, with these layers and changes. */
    async function save(id: string, layers: string[], from: Sent, changes: object = {}) {
      const map = await get(id);
      const body = {
        ...map,
        layers: layers.map((layerId) => ({ layerId, styleId: null, visible: true, opacity: 1 })),
        ...changes,
      };
      return answer("PUT", `/maps/${id}`, body, from);
    }
    async function newMap(owner: CurrentUser, layers: string[], open = false) {
      const { json } = await send(
        "POST",
        "/maps",
        { title: "M", layerIds: layers },
        { session: owner },
      );
      const id = json.map.id as string;
      if (open) {
        const path = `/maps/${id}/visibility`;
        expect(await answer("POST", path, { visibility: "public" }, { session: owner })).toBe(200);
      }
      return id;
    }
    const opened = async (id: string): Promise<string[]> =>
      (await sql("select opened_layer_ids::text[] as ids from karta.maps where id = $1", [id]))[0]
        .ids;

    it("takes a picture from a key that writes, where its user may edit the map (D-235)", async () => {
      const picture = async (id: string, key: string, method = "PUT") => {
        const res = await api.app.request(`/api/maps/${id}/thumbnail`, {
          method,
          headers: { authorization: `Bearer ${key}`, "content-type": "image/png" },
          ...(method === "PUT"
            ? { body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]) }
            : {}),
        });
        if (res.status < 400) return res.status;
        return ((await res.json()) as { error: string }).error;
      };
      const own = await newMap(publisher, []);
      expect(await picture(own, publisherKey)).toBe(200);
      expect((await get(own)).thumbnailChosen).toBe(true);
      expect(await picture(own, await newKey(publisher, "read"))).toBe("key_read_only");
      expect(await picture(own, publisherKey, "DELETE")).toBe("key_not_allowed");
      expect(await picture(await newMap(admin, []), publisherKey)).toBe("map_not_found");
      // A public map is an admin's to change, with a key as without.
      const open = await newMap(admin, [], true);
      expect(await picture(open, publisherKey)).toBe("admin_required");
      expect(await picture(open, adminKey)).toBe(200);
    });

    it("is saved with a key as it was read, and never made public by a save", async () => {
      const layer = await newLayer();
      const id = await newMap(publisher, [layer]);
      expect(await save(id, [layer], { key: publisherKey })).toBe(200);
      for (const key of [publisherKey, adminKey]) {
        for (const visibility of ["public", null, "other"]) {
          expect(await save(id, [layer], { key }, { visibility })).toBe("key_not_allowed");
        }
        expect(await save(id, [layer], { key }, { grantLayers: true })).toBe("key_not_allowed");
      }
      expect((await get(id)).visibility).toBe("private");
    });

    it("that is public opens no more, by an admin's key or its owner's", async () => {
      for (const [owner, key] of [
        [publisher, publisherKey],
        [admin, adminKey],
      ] as const) {
        const [first, second, third] = [await newLayer(), await newLayer(), await newLayer()];
        const id = await newMap(owner, [first, second], true);
        expect((await opened(id)).sort()).toEqual([first, second].sort());
        expect(await save(id, [first, second, third], { key })).toBe("key_not_allowed");
        expect((await get(id)).layers).toHaveLength(2);
        // One taken off is no longer opened, and can't come back with the key.
        expect(await save(id, [first], { key })).toBe(200);
        expect(await opened(id)).toEqual([first]);
        expect(await save(id, [first, second], { key })).toBe("key_not_allowed");
        expect(await save(id, [first, second], { session: owner })).toBe(200);
        expect((await opened(id)).sort()).toEqual([first, second].sort());
      }
    });

    it("that is public takes a public layer, which closes there once it is private", async () => {
      const open = await newLayer({ visibility: "public" });
      const id = await newMap(admin, [], true);
      expect(await save(id, [open], { key: adminKey })).toBe(200);
      expect(await opened(id)).toEqual([]);
    });

    it("doesn't open again a layer it had closed", async () => {
      const layer = await newLayer({ visibility: "public" });
      const id = await newMap(admin, [layer], true);
      await sql("update karta.layers set visibility = 'private' where id = $1", [layer]);
      await sql("update karta.maps set opened_layer_ids = '{}' where id = $1", [id]);
      expect(await save(id, [layer], { key: adminKey })).toBe(200);
      expect(await opened(id)).toEqual([]);
    });

    it("with a map key takes no layer, public ones either", async () => {
      const [first, second] = [await newLayer(), await newLayer({ visibility: "public" })];
      const id = await newMap(admin, [first]);
      const made = await send("POST", `/maps/${id}/keys`, { name: "Site" }, { session: admin });
      expect(await save(id, [first, second], { key: adminKey })).toBe("key_not_allowed");
      expect(await save(id, [first], { key: adminKey })).toBe(200);
      const revoke = `/api-keys/${made.json.key.id}/revoke`;
      expect(await answer("POST", revoke, undefined, { session: admin })).toBe(200);
      expect(await save(id, [first, second], { key: adminKey })).toBe(200);
    });

    it("that an admin shared grants the team nothing new", async () => {
      const outside = await addTeam(testDb, `Outside ${randomUUID()}`);
      const [first, second] = [await newLayer(), await newLayer()];
      const open = await newLayer({ visibility: "public" });
      const id = await newMap(admin, [first]);
      const share = `/maps/${id}/teams/${outside.id}`;
      expect(await answer("PUT", share, { grantLayers: true }, { session: admin })).toBeLessThan(
        300,
      );
      const granted = async () =>
        (
          await sql(
            "select granted_layer_ids::text[] as ids from karta.map_teams where map_id = $1",
            [id],
          )
        )[0].ids;
      expect(await granted()).toEqual([first]);
      expect(await save(id, [first, second], { key: adminKey })).toBe("key_not_allowed");
      expect(await save(id, [first, open], { key: adminKey })).toBe(200);
      expect(await granted()).toEqual([first]);
      expect(await save(id, [open], { key: adminKey })).toBe(200);
      expect(await granted()).toEqual([]);
    });
  });

  // --- Nothing got with a key outlives it by more than today. ---

  describe("what a key gives", () => {
    const soon = () => new Date(Date.now() + 30_000);

    it("a tile token ends with the key, and is never another team's", async () => {
      const expiresAt = soon();
      const key = await newKey(admin, "read", expiresAt);
      const { status, json } = await send("POST", "/tile-tokens", {}, { key });
      expect(status).toBe(200);
      expect(Date.parse(json.expiresAt)).toBeLessThanOrEqual(expiresAt.getTime());
      expect(await answer("POST", "/tile-tokens", { asTeam: team.id }, { key })).toBe(
        "invalid_body",
      );
    });

    it("signed addresses to send and fetch files end with the key", async () => {
      const seconds = () => {
        const options = api.storage.presigned.at(-1)?.options as { expiresIn: number } | undefined;
        return options?.expiresIn;
      };
      const create = (from: Sent, size = 10) =>
        send(
          "POST",
          "/uploads",
          { filename: "a.geojson", size, contentType: "application/geo+json", teamId: team.id },
          from,
        );
      const key = await newKey(publisher, "write", soon());
      expect((await create({ key })).status).toBe(201);
      expect(seconds()).toBeGreaterThan(0);
      expect(seconds()).toBeLessThanOrEqual(30);
      const big = await create({ key }, 100 * 1024 * 1024);
      const parts = `/uploads/${big.json.upload.id}/parts`;
      expect(await answer("POST", parts, { partNumbers: [1] }, { key })).toBe(200);
      expect(seconds()).toBeLessThanOrEqual(30);
      await create({ session: publisher });
      expect(seconds()).toBe(3600);

      const [{ id: upload }] = await sql(
        `insert into karta.uploads (storage_key, filename, size, content_type, status, uploaded_by, team_id)
         values ($1, 'b.geojson', 10, 'application/geo+json', 'uploaded', $2, $3) returning id`,
        [`uploads/${randomUUID()}/b.geojson`, publisher.id, team.id],
      );
      const [{ storage_key }] = await sql("select storage_key from karta.uploads where id = $1", [
        upload,
      ]);
      api.storage.objects.set(storage_key, 10);
      const { id } = await addUploadLayer(testDb, { id: upload });
      await givePermission(testDb, team.id, id, ["read", "manage"]);
      expect(await answer("GET", `/layers/${id}/upload/download`, undefined, { key })).toBeLessThan(
        400,
      );
      expect(seconds()).toBeLessThanOrEqual(30);
    });

    it("the event stream ends when the key is revoked, with or without news", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const news = {
        id: "job",
        type: "export",
        status: "running",
        progress: 0,
        createdBy: publisher.id,
        layerId: null,
        uploadId: null,
        finishedAt: null,
        routine: false,
      } as const;
      for (const wake of [
        () => api.events.publish(news),
        () => void vi.advanceTimersByTime(25_000),
      ]) {
        const key = await newKey(publisher, "read");
        const res = await api.app.request("/api/events", {
          headers: { authorization: `Bearer ${key}` },
        });
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        const read = async () => {
          const part = await reader.read();
          return part.done ? undefined : new TextDecoder().decode(part.value);
        };
        expect(await read()).toContain("ping");
        expect(await read()).toContain("live");
        wake();
        expect(await read()).toMatch(/event: (job|ping)/);
        await sql(
          `update karta.api_keys set revoked_at = now()
           where id = (select id from karta.api_keys order by created_at desc limit 1)`,
        );
        wake();
        expect(await read()).toBeUndefined();
      }
    });
  });

  // --- docs/automation.md. ---

  /** Runs them; `jobAnswer`, when given, answers the script's job lookups. */
  async function runPage(jobAnswer?: () => Response) {
    const run = promisify(execFile);
    const root = fileURLToPath(new URL("../../../../..", import.meta.url));
    const { stdout: script } = await run("python3", [
      "-I",
      join(root, "scripts/smoke/automation-example.py"),
    ]);
    // Sign-in, storage and the worker are stand-ins; the API and the commands are real.
    const app = new Hono();
    let url = "";
    const robot = await addPerson(testDb, `Robot${randomUUID()}`, "publisher", [team]);
    app.post("/api/auth/sign-in/email", async (c) => {
      expect(await c.req.json()).toEqual({ email: robot.email, password: "it's a secret" });
      c.header("set-cookie", `session=${robot.id}; Path=/; HttpOnly`);
      return c.json({});
    });
    const stored: string[] = [];
    app.put("/storage/*", async (c) => {
      const body = await c.req.text();
      stored.push(body);
      expect(c.req.header("content-type")).toBe("application/geo+json");
      api.storage.objects.set(c.req.path.slice("/storage/".length), body.length);
      return c.body(null);
    });
    const jobs: Record<string, unknown>[] = [];
    app.get("/api/jobs/*", async (_, next) => (jobAnswer ? jobAnswer() : next()));
    app.all("/api/*", async (c) => {
      const headers = new Headers(c.req.raw.headers);
      const session = /session=([\w-]+)/.exec(headers.get("cookie") ?? "")?.[1];
      if (session) headers.set("x-test-user", session);
      if (headers.get("origin") === url) headers.set("origin", TEST_APP_URL);
      const { pathname, search } = new URL(c.req.url);
      const res = await api.app.request(pathname + search, {
        method: c.req.method,
        headers,
        ...(c.req.method === "GET" ? {} : { body: await c.req.text() }),
      });
      if (pathname.endsWith("/complete") && res.ok) {
        // What the worker would do.
        const { job } = (await res.clone().json()) as { job: { id: string } };
        const [{ payload }] = await sql("select payload from karta.jobs where id = $1", [job.id]);
        jobs.push(payload);
        const layer = payload.layer_id ?? (await newLayer());
        await sql(
          `update karta.jobs set status = 'succeeded', finished_at = now(), result = $2 where id = $1`,
          [job.id, JSON.stringify({ layer_ids: [layer] })],
        );
      }
      return res;
    });
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
        url = `http://127.0.0.1:${info.port}`;
        resolve(s);
      });
    });
    const presign = vi
      .spyOn(api.storage, "presignPut")
      .mockImplementation(async (key) => `${url}/storage/${key}`);
    const dir = await mkdtemp(join(tmpdir(), "karta-automation-"));
    try {
      await writeFile(join(dir, "run.sh"), script);
      await writeFile(join(dir, "parks.geojson"), '{"old":1}');
      await writeFile(join(dir, "today.geojson"), '{"new":12}');
      const ran = await run("bash", [join(dir, "run.sh")], {
        cwd: dir,
        timeout: 20_000,
        env: {
          PATH: process.env.PATH,
          TMPDIR: dir,
          KARTA_URL: url,
          KARTA_EMAIL: robot.email,
          KARTA_PASSWORD: "it's a secret",
          KARTA_TEAM: team.name,
          KARTA_FILE: "parks.geojson",
          KARTA_NEW_FILE: "today.geojson",
        },
      }).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (e: { code: number | null; stdout: string; stderr: string }) => e,
      );
      return { ...ran, stored, jobs, robot };
    } finally {
      presign.mockRestore();
      await rm(dir, { recursive: true });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("runs the commands of docs/automation.md as they are on the page", async () => {
    const { code, stdout, stderr, stored, jobs, robot } = await runPage();
    expect(code, stderr).toBe(0);
    const layer = /^layer: (\S+)$/m.exec(stdout)?.[1];
    expect(layer).toBeTruthy();
    expect(stdout).toContain(`replaced: ${layer}`);
    expect(stdout).not.toContain("karta_");
    expect(stored).toEqual(['{"old":1}', '{"new":12}']);
    expect(jobs).toEqual([
      { job_id: expect.any(String), upload_id: expect.any(String), team_id: team.id },
      {
        job_id: expect.any(String),
        upload_id: expect.any(String),
        layer_id: layer,
        keep_row_rules: true,
      },
    ]);
    const [key] = await sql("select name, access from karta.api_keys where user_id = $1", [
      robot.id,
    ]);
    expect(key).toEqual({ name: "Nightly load", access: "write" });
  }, 30_000);

  it.each([
    [
      "a revoked key",
      () => Response.json({ error: "invalid_api_key" }, { status: 401 }),
      "invalid_api_key",
    ],
    ["a server error", () => new Response("down", { status: 502 }), "down"],
    ["an answer that isn't JSON", () => new Response("<html>"), "parse error"],
    ["an empty answer", () => new Response(""), "can't read job"],
    ["an answer without a job", () => Response.json({}), "can't read job"],
  ])(
    "the page's wait ends with a message on %s",
    async (_, jobAnswer, message) => {
      const { code, stdout, stderr } = await runPage(jobAnswer);
      // A script still polling would be killed, with no code.
      expect(code).toBeGreaterThan(0);
      expect(stderr).toContain(message);
      expect(stdout).not.toContain("layer:");
    },
    30_000,
  );
});
