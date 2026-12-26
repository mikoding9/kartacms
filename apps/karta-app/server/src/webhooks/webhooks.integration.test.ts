/**
 * Webhooks through /api, and the sender (D-177), over PostgreSQL as karta_app.
 * The receiver is a function; the last test sends over HTTP through the guard.
 */
import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AuditEntry, createAuditService } from "../audit/service.js";
import { auditTrail } from "../audit/trail.js";
import type { AuthEnv } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { parseAllowPrivate } from "../net/addresses.js";
import { createSafePoster, type SafePoster } from "../net/safe-post.js";
import { OutboundError } from "../net/types.js";
import { webhookRoutes } from "../routes/webhooks.js";
import { createSecretBox } from "../secrets.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createWebhookSender, RETRY_DELAYS_MS, type WebhookSender } from "./sender.js";
import { createWebhookService } from "./service.js";

type Sent = { url: string; headers: Record<string, string>; body: string };
type Receiver = (sent: Sent, signal: AbortSignal | undefined) => Promise<number> | number;

const URL_A = "https://hooks.example/a?key=hidden";

describe.skipIf(!adminUrl)("webhooks (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono<AuthEnv>;
  let sender: WebhookSender;
  let admin: { id: string; email: string };
  let receiver: Receiver;
  let sent: Sent[];
  let audit: AuditEntry[];
  let logs: string[];
  const senders: WebhookSender[] = [];
  const secrets = createSecretBox({ key: Buffer.alloc(32, 1) });
  const poster: SafePoster = {
    async post(url, init) {
      const message = { url, headers: init.headers, body: init.body };
      sent.push(message);
      return { status: await receiver(message, init.signal) };
    },
    async check(url) {
      if (url.includes("private")) throw new OutboundError("blocked_address", "Not allowed.");
    },
  };

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;
  const record = async (entry: AuditEntry) => {
    audit.push(entry);
  };
  const log = (message: string) => {
    logs.push(message);
  };

  function newSender(options: { pollMs?: number; stopGraceMs?: number } = {}): WebhookSender {
    const made = createWebhookSender(db, { poster, secrets, audit: { record }, log, ...options });
    senders.push(made);
    return made;
  }
  function routes(options: { key?: boolean } = {}): Hono<AuthEnv> {
    const made = new Hono<AuthEnv>();
    made.use("*", async (c, next) => {
      c.set("user", { ...admin, isAdmin: true } as never);
      await next();
    });
    made.use("*", auditTrail({ ...createAuditService(db), record }, log));
    made.route(
      "/api",
      webhookRoutes(
        createWebhookService(db, {
          secrets: options.key === false ? createSecretBox({}) : secrets,
          poster,
          sender,
        }),
      ),
    );
    return made;
  }

  async function ask(method: string, path: string, body?: unknown, on = app) {
    const res = await on.request(`/api/webhooks${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
    const json = (text ? JSON.parse(text) : undefined) as any;
    return { status: res.status, body: json };
  }
  const input = { name: "Hook", url: URL_A, events: ["layer.deleted", "layer.created"] };
  async function hook(over: Record<string, unknown> = {}): Promise<{ id: string; secret: string }> {
    const { status, body } = await ask("POST", "", { ...input, ...over });
    expect(status, JSON.stringify(body)).toBe(201);
    return { id: body.webhook.id, secret: body.secret };
  }
  async function deliver(webhookId: string, values: Record<string, unknown> = {}): Promise<string> {
    const row: Record<string, unknown> = {
      webhook_id: webhookId,
      event: "layer.created",
      payload: { type: "layer.created", data: { title: "Roads" } },
      ...values,
    };
    const names = Object.keys(row);
    const [made] = await sql(
      `insert into karta.webhook_deliveries (${names.join(", ")})
       values (${names.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
      names.map((n) => (n === "payload" ? JSON.stringify(row[n]) : row[n])),
    );
    return made.id;
  }
  const delivery = async (id: string) =>
    (
      await sql(
        `select *, extract(epoch from next_attempt_at - now())::float8 as wait
         from karta.webhook_deliveries where id = $1`,
        [id],
      )
    )[0];
  const webhook = async (id: string) =>
    (await sql("select * from karta.webhooks where id = $1", [id]))[0];
  const due = (id: string) =>
    sql("update karta.webhook_deliveries set next_attempt_at = now() where id = $1", [id]);
  const inAMinute = () => new Date(Date.now() + 60_000);

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    const ada = await addPerson(testDb, "Ada", "admin");
    admin = { id: ada.id, email: ada.email };
    db = createDb(testDb.urlFor("karta_app"), "10s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await sql("delete from karta.webhooks");
    sent = [];
    audit = [];
    logs = [];
    receiver = () => 200;
    sender = newSender();
    app = routes();
  });
  afterEach(async () => {
    await Promise.all(senders.splice(0).map((s) => s.stop()));
  });

  // --- The API ---

  it("adds, lists, changes and deletes webhooks", async () => {
    const created = await ask("POST", "", input);
    expectDocumented("createWebhook", 201, created.body);
    expect(created.body.secret).toMatch(/^whsec_/);
    const { id } = created.body.webhook;
    expect(created.body.webhook).toMatchObject({
      name: "Hook",
      events: ["layer.created", "layer.deleted"],
      layerIds: null,
      enabled: true,
      stopped: false,
      lastDelivery: null,
    });
    await deliver(id);
    const list = await ask("GET", "");
    expectDocumented("listWebhooks", 200, list.body);
    expect(list.body.webhooks).toMatchObject([{ id, lastDelivery: { status: "pending" } }]);
    // Neither the secret nor what it is stored as.
    expect(JSON.stringify(list.body)).not.toMatch(/whsec|secret|cipher/i);
    const [stored] = await sql("select secret_ciphertext from karta.webhooks");
    expect(stored.secret_ciphertext.toString("latin1")).not.toContain("whsec");

    const changed = await ask("PATCH", `/${id}`, { name: "Other", enabled: false });
    expectDocumented("updateWebhook", 200, changed.body);
    expect(changed.body.webhook).toMatchObject({ name: "Other", enabled: false, url: URL_A });
    expect((await ask("DELETE", `/${id}`)).status).toBe(204);
    expect((await ask("GET", "")).body.webhooks).toEqual([]);
    expect(await sql("select 1 from karta.webhook_deliveries")).toEqual([]);

    expect(audit.map((e) => [e.action, e.entityType, e.entityId, e.title])).toEqual([
      ["create", "webhook", id, "Hook"],
      ["update", "webhook", id, "Other"],
      ["delete", "webhook", id, "Other"],
    ]);
    expect(audit[1]?.details).toEqual({ changed: ["name", "enabled"] });
    expect(JSON.stringify(audit)).not.toMatch(/hooks\.example|whsec/);
  });

  it("refuses what can't be a webhook", async () => {
    const code = async (over: object) => {
      const { status, body } = await ask("POST", "", { ...input, ...over });
      return `${status} ${body.error}`;
    };
    expect(await code({ url: "ftp://hooks.example" })).toBe("400 invalid_body");
    expect(await code({ events: [] })).toBe("400 invalid_body");
    expect(await code({ events: ["layer.exploded"] })).toBe("400 invalid_body");
    expect(await code({ layerIds: [] })).toBe("400 invalid_body");
    expect(await code({ secret: "mine" })).toBe("400 invalid_body");
    expect(await code({ url: "https://private.example" })).toBe("422 url_not_allowed");
    expect(await code({ layerIds: [admin.id] })).toBe("422 layer_not_found");
    expect((await ask("POST", "", input, routes({ key: false }))).body.error).toBe(
      "secrets_key_missing",
    );
    expect((await ask("GET", "", undefined, routes({ key: false }))).body.canAdd).toBe(false);
    expect((await ask("GET", "")).body.canAdd).toBe(true);
    await sql(
      `insert into karta.webhooks (name, url, secret_ciphertext, events)
       select 'x', 'https://x.example', '', '{job.failed}' from generate_series(1, 50)`,
    );
    expect(await code({})).toBe("409 too_many_webhooks");
    for (const id of ["nope", admin.id]) {
      for (const [method, path, body] of [
        ["PATCH", `/${id}`, { name: "x" }],
        ["DELETE", `/${id}`],
        ["POST", `/${id}/rotate-secret`],
        ["POST", `/${id}/test`],
        ["GET", `/${id}/deliveries`],
        ["POST", `/${id}/deliveries/${id}/resend`],
      ] as const) {
        const answer = await ask(method, path, body);
        expect(answer.body.error, `${method} ${path}`).toBe("webhook_not_found");
      }
    }
  });

  it("keeps a chosen layer that is gone, but takes no new one", async () => {
    const { id } = await hook();
    await sql("update karta.webhooks set layer_ids = array[$1::uuid] where id = $2", [
      admin.id,
      id,
    ]);
    expect((await ask("PATCH", `/${id}`, { layerIds: [admin.id] })).status).toBe(200);
    expect((await ask("PATCH", `/${id}`, { layerIds: [admin.id, id] })).body.error).toBe(
      "layer_not_found",
    );
    expect((await ask("PATCH", `/${id}`, { layerIds: null })).body.webhook.layerIds).toBeNull();
  });

  it("pages deliveries, newest first, with ties", async () => {
    const { id } = await hook();
    await sql(
      `insert into karta.webhook_deliveries (webhook_id, event, payload, status, created_at)
       select $1, 'layer.created', '{"data": {"title": "Roads"}}', 'delivered',
         '2026-12-24 01:02:03.123456+00'::timestamptz + (n / 40) * interval '1 microsecond'
       from generate_series(1, 120) n`,
      [id],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const { body }: Awaited<ReturnType<typeof ask>> = await ask(
        "GET",
        `/${id}/deliveries${cursor ? `?cursor=${cursor}` : ""}`,
      );
      expectDocumented("listWebhookDeliveries", 200, body);
      expect(body.deliveries[0]).toMatchObject({ title: "Roads", nextAttemptAt: null });
      seen.push(...body.deliveries.map((d: { id: string }) => d.id));
      cursor = body.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    const ids = await sql(
      "select id from karta.webhook_deliveries order by created_at desc, id desc",
    );
    expect(seen).toEqual(ids.map((r) => r.id));
    const badTime = Buffer.from(JSON.stringify(["2026-99-99 00:00:00+00", id])).toString(
      "base64url",
    );
    for (const bad of ["x", badTime]) {
      const { body } = await ask("GET", `/${id}/deliveries?cursor=${bad}`);
      expect(body.error).toBe("invalid_query");
    }
  });

  // --- Sending ---

  it("sends a signed message, and signs with the new secret after a rotation", async () => {
    const { id, secret } = await hook();
    const first = await deliver(id);
    await sender.drain();
    const rotated = await ask("POST", `/${id}/rotate-secret`);
    expectDocumented("rotateWebhookSecret", 200, rotated.body);
    expect(rotated.body.secret).not.toBe(secret);
    await deliver(id);
    await sender.drain();
    expect(sent).toHaveLength(2);
    sent.forEach((m, i) => {
      const key = Buffer.from((i ? rotated.body.secret : secret).slice(6), "base64");
      const at = m.headers["webhook-timestamp"];
      const expected = createHmac("sha256", key)
        .update(`${m.headers["webhook-id"]}.${at}.${m.body}`)
        .digest("base64");
      expect(m.headers["webhook-signature"]).toBe(`v1,${expected}`);
      expect(Math.abs(Number(at) - Date.now() / 1000)).toBeLessThan(10);
    });
    expect(sent[0]?.headers["webhook-id"]).toBe(first);
    expect(sent[0]?.headers["content-type"]).toBe("application/json");
    expect(await delivery(first)).toMatchObject({
      status: "delivered",
      attempts: 1,
      response_status: 200,
      error: null,
    });
    expect(JSON.stringify(audit)).not.toContain("whsec");
  });

  it("tries again after longer and longer, then gives up", async () => {
    const { id } = await hook();
    const m = await deliver(id);
    receiver = () => 500;
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      await due(m);
      await sender.drain();
      const row = await delivery(m);
      expect(row).toMatchObject({ status: "pending", attempts: i + 1, response_status: 500 });
      expect(row.wait).toBeGreaterThan(delay / 1000 - 5);
      expect(row.wait).toBeLessThanOrEqual((delay / 1000) * 1.1);
    }
    await due(m);
    await sender.drain();
    expect(await delivery(m)).toMatchObject({
      status: "failed",
      attempts: 7,
      error: "The server answered with status 500.",
    });
    expect(new Set(sent.map((s) => s.headers["webhook-id"]))).toEqual(new Set([m]));
    // Failing, but not for days.
    expect(await webhook(id)).toMatchObject({ enabled: true, failing_since: expect.any(Date) });
    receiver = () => 204;
    await deliver(id);
    await sender.drain();
    expect((await webhook(id)).failing_since).toBeNull();
  });

  it("takes a redirect, no answer and a lost secret for failures, without the address", async () => {
    const { id } = await hook();
    const outcomes: [Receiver, RegExp][] = [
      [() => 302, /redirect \(302\)/],
      [() => Promise.reject(new OutboundError("timeout", "The request timed out.")), /timed out/],
      [() => Promise.reject(new Error(`connect ${URL_A}`)), /^The request failed\.$/],
    ];
    for (const [answer, error] of outcomes) {
      receiver = answer;
      const m = await deliver(id);
      await sender.drain();
      expect((await delivery(m)).error).toMatch(error);
    }
    await sql("update karta.webhooks set secret_ciphertext = 'x'");
    sent = [];
    const m = await deliver(id);
    await sender.drain();
    expect(await delivery(m)).toMatchObject({
      status: "pending",
      error: expect.stringMatching(/KARTA_SECRETS_KEY/),
    });
    expect(sent).toEqual([]);
  });

  it("turns a webhook off after 5 days of failures, once a message is given up", async () => {
    const { id } = await hook();
    receiver = () => 500;
    await sql("update karta.webhooks set failing_since = now() - interval '6 days'");
    await deliver(id);
    await sender.drain();
    // One bad attempt isn't the end.
    expect((await webhook(id)).enabled).toBe(true);
    const waiting = await deliver(id, { next_attempt_at: inAMinute() });
    await deliver(id, { attempts: 6 });
    await sender.drain();
    expect(await webhook(id)).toMatchObject({ enabled: false, stopped_at: expect.any(Date) });
    expect(audit.at(-1)).toMatchObject({
      actorId: null,
      actorLabel: "Webhooks",
      action: "stop",
      entityType: "webhook",
      entityId: id,
      title: "Hook",
      details: { reason: "failing" },
    });
    expect(`${JSON.stringify(audit)}${logs}`).not.toContain("hooks.example");
    // What waited is not sent.
    sent = [];
    await sender.drain();
    expect(sent).toEqual([]);
    expect(await delivery(waiting)).toMatchObject({
      status: "failed",
      error: "The webhook is turned off.",
    });
    const { body } = await ask("PATCH", `/${id}`, { enabled: true });
    expect(body.webhook).toMatchObject({ enabled: true, stopped: false, failingSince: null });
  });

  it("turns a webhook off at once on a 410", async () => {
    const { id } = await hook();
    receiver = () => 410;
    const m = await deliver(id);
    await sender.drain();
    expect(await delivery(m)).toMatchObject({
      status: "failed",
      attempts: 1,
      response_status: 410,
    });
    expect((await ask("GET", "")).body.webhooks[0]).toMatchObject({
      enabled: false,
      stopped: true,
      stoppedAt: expect.any(String),
    });
    expect(audit.at(-1)?.details).toEqual({ reason: "gone" });
  });

  it("does not turn off a webhook that has moved since", async () => {
    const { id } = await hook();
    receiver = async () => {
      await ask("PATCH", `/${id}`, { url: "https://new.example/" });
      return 410;
    };
    await deliver(id);
    await sender.drain();
    expect(await webhook(id)).toMatchObject({ enabled: true, failing_since: null });
  });

  it("sends a test once and says what came back, also while off", async () => {
    const { id } = await hook();
    await ask("PATCH", `/${id}`, { enabled: false });
    receiver = () => 500;
    const failed = await ask("POST", `/${id}/test`);
    expectDocumented("testWebhook", 200, failed.body);
    expect(failed.body.delivery).toMatchObject({
      event: "test",
      status: "failed",
      attempts: 1,
      responseStatus: 500,
      subjectId: null,
      title: null,
    });
    receiver = () => 200;
    expect((await ask("POST", `/${id}/test`)).body.delivery.status).toBe("delivered");
    expect(JSON.parse(sent[0]?.body ?? "")).toEqual({
      type: "test",
      timestamp: expect.any(String),
      data: { message: "A test from Karta." },
    });
    // A failed test doesn't count against the webhook.
    expect((await webhook(id)).failing_since).toBeNull();
    expect(audit.at(-1)).toMatchObject({ action: "test", entityType: "webhook", title: "Hook" });
  });

  it("sends a message again when asked, with the same id", async () => {
    const { id } = await hook({ events: ["layer.data_changed"] });
    const subject = { event: "layer.data_changed", subject_id: admin.id };
    const old = await deliver(id, { ...subject, status: "failed", attempts: 0, error: "Off." });
    // One that waits for the same layer must not be in the way.
    const waiting = await deliver(id, { ...subject, next_attempt_at: inAMinute() });
    const again = await ask("POST", `/${id}/deliveries/${old}/resend`);
    expect(again.status).toBe(202);
    expectDocumented("resendWebhookDelivery", 202, again.body);
    expect(again.body.delivery).toMatchObject({ id: old, status: "pending", error: null });
    for (const busy of [old, waiting]) {
      const { body } = await ask("POST", `/${id}/deliveries/${busy}/resend`);
      expect(body.error).toBe("delivery_pending");
    }
    await sender.drain();
    expect(sent.map((s) => s.headers["webhook-id"])).toEqual([old]);
    expect((await delivery(old)).status).toBe("delivered");
    expect(audit.at(-1)).toMatchObject({
      action: "resend",
      entityType: "webhook_delivery",
      entityId: old,
      details: { parent: { type: "webhook", id } },
    });
    const { id: other } = await hook();
    for (const path of [`/${id}/deliveries/${admin.id}`, `/${other}/deliveries/${old}`]) {
      expect((await ask("POST", `${path}/resend`)).body.error).toBe("delivery_not_found");
    }
    await ask("PATCH", `/${id}`, { enabled: false });
    expect((await ask("POST", `/${id}/deliveries/${old}/resend`)).body.error).toBe("webhook_off");
  });

  it("sends each message once when several replicas send", async () => {
    const hooks = [await hook(), await hook(), await hook()];
    for (let i = 0; i < 30; i++) await deliver(hooks[i % 3]?.id ?? "");
    await Promise.all([sender, newSender(), newSender()].map((s) => s.drain()));
    const left = await sql(
      "select 1 from karta.webhook_deliveries where status <> 'delivered' or attempts <> 1",
    );
    expect(left).toEqual([]);
    expect(sent).toHaveLength(30);
  });

  it("sends a message again whose sender died, and ignores what that one says later", async () => {
    const { id } = await hook();
    const m = await deliver(id);
    let answerFirst: (status: number) => void = () => {};
    receiver = () =>
      new Promise((resolve) => {
        answerFirst = resolve;
      });
    const lost = sender.drain();
    await expect.poll(() => sent.length).toBe(1);
    const other = newSender();
    await other.drain();
    // Still the first one's.
    expect(sent).toHaveLength(1);
    expect((await delivery(m)).wait).toBeGreaterThan(30);
    await due(m);
    receiver = () => 200;
    await other.drain();
    expect(await delivery(m)).toMatchObject({ status: "delivered", attempts: 2 });
    answerFirst(500);
    await lost;
    expect(await delivery(m)).toMatchObject({ status: "delivered", response_status: 200 });
  });

  it("isn't held up by slow or dead receivers", async () => {
    const release: (() => void)[] = [];
    receiver = ({ url }) =>
      url.includes("slow") ? new Promise((resolve) => release.push(() => resolve(200))) : 200;
    const slow = () => sent.filter((s) => s.url.includes("slow"));
    for (let i = 0; i < 6; i++) {
      const { id } = await hook({ url: `https://slow.example/${i}` });
      await sql("update karta.webhooks set failing_since = now() where id = $1", [id]);
      for (let n = 0; n < 5; n++) await deliver(id);
    }
    const { id } = await hook({ url: "https://slow.example/new" });
    for (let n = 0; n < 5; n++) await deliver(id);
    const quick = await hook({ url: "https://quick.example/" });
    const running = newSender({ pollMs: 20 });
    running.start();
    // Four places for all that are failing, two for the slow one.
    await expect.poll(() => slow().length).toBe(6);
    for (let n = 0; n < 5; n++) await deliver(quick.id);
    await expect.poll(() => sent.filter((s) => s.url.includes("quick")).length).toBe(5);
    expect(slow()).toHaveLength(6);
    expect(slow().filter((s) => s.url.endsWith("/new"))).toHaveLength(2);
    receiver = () => 200;
    for (const go of release) go();
    await expect.poll(() => sent.length, { timeout: 5000 }).toBe(40);
  });

  it("stops without losing what is under way", async () => {
    const { id } = await hook();
    const m = await deliver(id);
    receiver = (_sent, signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new OutboundError("timeout", "The request timed out.")),
        );
      });
    const running = newSender({ pollMs: 20, stopGraceMs: 50 });
    running.start();
    await expect.poll(() => sent.length).toBe(1);
    await running.stop();
    const row = await delivery(m);
    expect(row).toMatchObject({ status: "pending", error: null });
    expect(row.wait).toBeLessThanOrEqual(0);
    expect((await webhook(id)).failing_since).toBeNull();
    receiver = () => 200;
    await sender.drain();
    expect((await delivery(m)).status).toBe("delivered");
  });

  it("stops in time with a database that doesn't answer", async () => {
    const silent = { execute: vi.fn(() => new Promise(() => {})) } as unknown as Db;
    const running = createWebhookSender(silent, { poster, secrets, stopGraceMs: 10 });
    running.start();
    expect(silent.execute).toHaveBeenCalled();
    const begun = Date.now();
    await running.stop();
    expect(Date.now() - begun).toBeLessThan(3_000);
  });

  it("deletes a webhook whose message is under way", async () => {
    const { id } = await hook();
    await deliver(id);
    receiver = async () => {
      expect((await ask("DELETE", `/${id}`)).status).toBe(204);
      return 500;
    };
    await sender.drain();
    expect(logs).toEqual([]);
    expect(await sql("select 1 from karta.webhook_deliveries")).toEqual([]);
  });

  it("sends over HTTP through the guard", async () => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        bodies.push(body);
        res.end("thanks");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { id } = await hook({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    });
    const through = (allowed: string) =>
      createWebhookSender(db, {
        secrets,
        poster: createSafePoster({ timeoutMs: 1000, allowPrivate: parseAllowPrivate(allowed) }),
      });
    const refused = await deliver(id);
    await through("").drain();
    expect(await delivery(refused)).toMatchObject({
      status: "pending",
      error: "The host resolves to an address that is not allowed.",
    });
    expect(bodies).toEqual([]);
    const taken = await deliver(id);
    await through("127.0.0.1").drain();
    expect((await delivery(taken)).status).toBe("delivered");
    expect(JSON.parse(bodies[0] ?? "")).toEqual({
      type: "layer.created",
      data: { title: "Roads" },
    });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
});
