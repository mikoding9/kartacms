/**
 * What wakes the webhook sender (D-274), over PostgreSQL and wired as in main.ts.
 * Unless a test says otherwise, a sender that isn't woken sleeps for a minute, so
 * what is sent here in time was sent because of a notification or a due time.
 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { JobEventHub } from "../jobs/events.js";
import { createSecretBox } from "../secrets.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createWebhookSender, WEBHOOKS_CHANNEL } from "./sender.js";
import { createWebhookService } from "./service.js";

const MINUTE = 60_000;
/** "Within a few seconds", on a busy machine. */
const SOON = { timeout: 4000, interval: 20 };

describe.skipIf(!adminUrl)("waking the webhook sender (integration, D-274)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let hook: string;
  let sent: { id: string; at: number }[];
  let answer: () => number;
  const stops: (() => Promise<unknown>)[] = [];
  const secrets = createSecretBox({ key: Buffer.alloc(32, 1) });
  const poster = {
    async post(_url: string, init: { headers: Record<string, string> }) {
      sent.push({ id: init.headers["webhook-id"] ?? "", at: Date.now() });
      return { status: answer() };
    },
    async check() {},
  };

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** One background replica. `deaf`: its connection is up, but the notifications get lost. */
  async function replica(options: { pollMs?: number; safetyMs?: number; deaf?: boolean } = {}) {
    const { pollMs = MINUTE, safetyMs = MINUTE, deaf = false } = options;
    let wake = () => {};
    const hub = new JobEventHub({
      listenUrl: testDb.urlFor("karta_app"),
      also: { [WEBHOOKS_CHANNEL]: () => wake() },
      onReconnect: () => wake(),
    });
    await hub.start();
    const sender = createWebhookSender(db, {
      poster,
      secrets,
      listening: () => hub.listening,
      pollMs,
      safetyMs,
    });
    if (!deaf) wake = sender.poke;
    sender.start();
    stops.push(() => Promise.all([sender.stop(), hub.stop()]));
    // Its first look is over: what comes now has to wake it.
    await pause(200);
    return { hub, sender };
  }

  async function addHook(): Promise<string> {
    const [row] = await sql(
      `insert into karta.webhooks (name, url, secret_ciphertext, events)
       values ('Hook', 'https://hooks.example/', $1, '{job.failed}') returning id`,
      [secrets.encrypt(`whsec_${Buffer.alloc(32, 2).toString("base64")}`)],
    );
    return row.id;
  }
  /** A message that waits, due in so many ms. */
  async function message(dueMs = 0, attempts = 0): Promise<string> {
    const [row] = await sql(
      `insert into karta.webhook_deliveries (webhook_id, event, payload, attempts, next_attempt_at)
       values ($1, 'job.failed', '{}', $2, now() + $3 * interval '1 ms') returning id`,
      [hook, attempts, dueMs],
    );
    return row.id;
  }
  const delivery = async (id: string) =>
    (await sql("select * from karta.webhook_deliveries where id = $1", [id]))[0];
  const ids = () => sent.map((s) => s.id);

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "10s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await sql("delete from karta.webhooks");
    hook = await addHook();
    sent = [];
    answer = () => 200;
  });
  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  });

  it("notifies of what can make something due, and of nothing else", async () => {
    const listener = new pg.Client({ connectionString: testDb.urlFor("karta_app") });
    await listener.connect();
    stops.push(() => listener.end());
    let heard = 0;
    listener.on("notification", () => heard++);
    await listener.query(`listen ${WEBHOOKS_CHANNEL}`);
    /** As karta-app, whose rights the triggers run with. */
    const notified = async (text: string) => {
      const before = heard;
      await testDb.query("karta_app", text);
      await pause(100);
      // What was sent before this answer has arrived with it.
      await listener.query("select 1");
      return heard - before;
    };
    const add = (status: string) =>
      `insert into karta.webhook_deliveries (webhook_id, event, payload, status)
       select '${hook}', 'job.failed', '{}', '${status}' from generate_series(1, 3)`;
    const change = (set: string) => `update karta.webhook_deliveries set ${set}`;
    // Once for a transaction, however many messages it writes.
    expect(await notified(add("pending"))).toBe(1);
    expect(await notified(add("delivered"))).toBe(0);
    await sql("delete from karta.webhook_deliveries where status = 'delivered'");
    // A claim, and its retry or end.
    expect(await notified(change("attempts = 1, next_attempt_at = now() + '1 minute'"))).toBe(0);
    expect(await notified(change("error = 'x', next_attempt_at = now() + '5 minutes'"))).toBe(0);
    expect(await notified(change("next_attempt_at = now() + '5 seconds'"))).toBe(1);
    expect(await notified(change("status = 'failed'"))).toBe(0);
    expect(await notified(change("status = 'pending', next_attempt_at = now()"))).toBe(1);
    const webhook = (set: string) => `update karta.webhooks set ${set}`;
    expect(await notified(webhook("enabled = false"))).toBe(1);
    expect(await notified(webhook("enabled = false, name = 'Other'"))).toBe(0);
    expect(await notified(webhook("enabled = true"))).toBe(1);
  });

  it("sends what the worker's change writes, and only once that is committed", async () => {
    await replica();
    const [job] = await sql(
      "insert into karta.jobs (type, status, payload) values ('noop', 'running', '{}') returning id",
    );
    const worker = new pg.Client({ connectionString: testDb.urlFor("karta_worker") });
    await worker.connect();
    stops.push(() => worker.end());
    const fail = "update karta.jobs set status = 'failed' where id = $1";
    await worker.query("begin");
    await worker.query(fail, [job.id]);
    await worker.query("rollback");
    await worker.query("begin");
    await worker.query(fail, [job.id]);
    await pause(300);
    expect(sent).toEqual([]);
    await worker.query("commit");
    await expect.poll(() => sent.length, SOON).toBe(1);
  });

  it("sends again what an admin asks for on a replica that doesn't send", async () => {
    await replica();
    const id = await message();
    await expect.poll(() => delivery(id).then((d) => d.status), SOON).toBe("delivered");
    const elsewhere = createWebhookSender(db, { poster, secrets });
    await createWebhookService(db, { secrets, poster, sender: elsewhere }).resend(hook, id);
    await expect.poll(ids, SOON).toEqual([id, id]);
  });

  it("marks what waits for a webhook as failed when it is turned off, and sends when it is on again", async () => {
    await replica();
    const waiting = await message(MINUTE);
    await sql("update karta.webhooks set enabled = false");
    await expect.poll(() => delivery(waiting).then((d) => d.status), SOON).toBe("failed");
    await sql("update karta.webhooks set enabled = true");
    const id = await message();
    await expect.poll(ids, SOON).toEqual([id]);
  });

  it("sends what was due when it starts", async () => {
    const late = await message(-MINUTE);
    const lost = await message(-1000, 1);
    await replica();
    await expect.poll(() => ids().sort(), SOON).toEqual([late, lost].sort());
  });

  it("takes over a message whose lease or wait ends, from a replica that is gone", async () => {
    await replica();
    const begun = Date.now();
    const id = await message(1500, 1);
    await expect.poll(ids, SOON).toEqual([id]);
    expect((sent[0]?.at ?? 0) - begun).toBeGreaterThanOrEqual(1400);
    expect(await delivery(id)).toMatchObject({ attempts: 2 });
  });

  it("tries a failed message again when its wait ends", async () => {
    await replica();
    answer = () => (sent.length === 1 ? 500 : 200);
    const id = await message();
    await expect.poll(ids, { timeout: 9000, interval: 20 }).toEqual([id, id]);
    // 5 seconds, and up to a tenth more.
    const waited = (sent[1]?.at ?? 0) - (sent[0]?.at ?? 0);
    expect(waited).toBeGreaterThanOrEqual(4900);
    expect(waited).toBeLessThan(8000);
    await expect.poll(() => delivery(id).then((d) => d.status), SOON).toBe("delivered");
  });

  it("looks for what it missed when its connection is back", async () => {
    const { hub } = await replica();
    const cut = await sql(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where datname = current_database() and application_name = 'karta-app job events listener'`,
    );
    expect(cut).toHaveLength(1);
    await expect.poll(() => hub.listening, SOON).toBe(false);
    const id = await message();
    await expect.poll(ids, SOON).toEqual([id]);
    expect(hub.listening).toBe(true);
  });

  it("finds a message whose notification was lost at the next slow look", async () => {
    await replica({ deaf: true, safetyMs: 1000 });
    const id = await message();
    expect(sent).toEqual([]);
    await expect.poll(ids, SOON).toEqual([id]);
  });

  it("comes back soon for a due message that a change holds", async () => {
    await replica({ pollMs: 300 });
    const id = await message(500);
    const change = new pg.Client({ connectionString: testDb.urlFor("karta_app") });
    await change.connect();
    stops.push(() => change.end());
    await change.query("begin");
    await change.query("update karta.webhook_deliveries set payload = '{}' where id = $1", [id]);
    await pause(1200);
    expect(sent).toEqual([]);
    await change.query("commit");
    await expect.poll(ids, SOON).toEqual([id]);
  });

  it("sends each message once with several replicas awake", async () => {
    await Promise.all([replica(), replica(), replica()]);
    const all = await Promise.all(Array.from({ length: 30 }, () => message()));
    await expect.poll(() => sent.length, SOON).toBeGreaterThanOrEqual(30);
    await pause(300);
    expect(ids().sort()).toEqual(all.sort());
  });
});
