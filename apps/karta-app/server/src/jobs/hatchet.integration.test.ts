import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createHatchetQueue } from "./hatchet.js";
import { createJobService } from "./service.js";

/**
 * Enqueues the noop task on the dev stack's Hatchet Lite with the settings from
 * .env (HATCHET_CLIENT_TOKEN, HATCHET_CLIENT_HOST_PORT=localhost:7077,
 * HATCHET_CLIENT_TLS_STRATEGY=none). Only enqueueing is checked: whether the
 * dev worker runs the task is the worker's business.
 */
const enabled = process.env.KARTA_TEST_HATCHET === "true" && Boolean(adminUrl);

describe.skipIf(!enabled)("Hatchet job queue (integration, KARTA_TEST_HATCHET)", () => {
  let testDb: TestDatabase;
  let db: Db;

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("enqueues the noop task and stores the run id", async () => {
    const config = loadConfig({ ...process.env, KARTA_SERVER_ROLE: "api" });
    if (!config.hatchet) throw new Error("Hatchet settings missing");
    const logged: string[] = [];
    const jobs = createJobService(db, createHatchetQueue(config.hatchet), {
      log: (m) => logged.push(m),
    });
    const job = await jobs.start({ type: "noop", payload: { message: "karta-app test" } });
    expect(job.error).toBeNull();
    expect(job.status).not.toBe("failed");
    expect(job.hatchetRunId).toMatch(/^[0-9a-f-]{36}$/);

    // The dev worker reads the dev database, not this test database, so it
    // never claims this job: it is still queued and can be cancelled. The
    // cancel goes through Hatchet's REST API, best effort, so check the log.
    const cancelled = await jobs.cancel(job.id, "system");
    expect(cancelled.status).toBe("cancelled");
    expect(logged).toEqual([]);
  });

  it("knows the state of a run, and says so when there is none (D-155)", async () => {
    const config = loadConfig({ ...process.env, KARTA_SERVER_ROLE: "api" });
    if (!config.hatchet) throw new Error("Hatchet settings missing");
    const queue = createHatchetQueue(config.hatchet);
    expect(await queue.runState(randomUUID())).toBe("unknown");
    // Hatchet refuses this one (400): not an answer about a run.
    await expect(queue.runState("not-a-run-id")).rejects.toThrow();

    // A real run, which Hatchet lists a moment after it is enqueued.
    const runId = await queue.enqueue("noop", { job_id: randomUUID() });
    await expect.poll(() => queue.runState(runId), { timeout: 15_000 }).not.toBe("unknown");
    // Hatchet looks for the run before it checks the token, so a refused token
    // shows only here: an error, never "unknown".
    const token = config.hatchet.token.replace(/[^.]+$/, (signature) =>
      "A".repeat(signature.length),
    );
    const stranger = createHatchetQueue({ ...config.hatchet, token });
    await expect(stranger.runState(runId)).rejects.toThrow();
  });
});
