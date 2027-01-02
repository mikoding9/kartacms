import { describe, expect, it } from "vitest";
import type { Tx } from "../db/client.js";
import { noJobQueue } from "./queue.js";
import { lostJobMessage } from "./service.js";
import { fillIn, tasksWith } from "./tasks.js";

describe("the tasks' settings", () => {
  it("are the shared ones without a setting", () => {
    const tasks = tasksWith({});
    expect(tasks.vector_ingest).toMatchObject({ budgetSize: 4, timeoutSeconds: 7200 });
    expect(tasks.noop).toMatchObject({ queue: "light", timeoutSeconds: 30 });
  });

  it("take the operator's numbers, in seconds", () => {
    const tasks = tasksWith({
      KARTA_USER_LOAD_CONCURRENCY: 1,
      KARTA_BUILD_TIMEOUT_SECONDS: 60,
      KARTA_SCHEDULE_TIMEOUT_MS: 1500,
    });
    expect(tasks.recipe_run.budgetSize).toBe(1);
    expect(tasks.raster_build).toMatchObject({ budgetSize: 1, timeoutSeconds: 60 });
    expect(tasks.vector_ingest.timeoutSeconds).toBe(7200);
    // The download, and then the time to store the file and record the job.
    expect(tasks.app_schedule_run.timeoutSeconds).toBe(2 + 900);
  });
});

describe("fillIn", () => {
  it("fills every name in, and gives nothing when a value is missing", () => {
    expect(fillIn("ingest:{person}", { person: "p" })).toBe("ingest:p");
    expect(fillIn("export", {})).toBe("export");
    expect(fillIn("host:{host}", { host: null })).toBeUndefined();
    expect(fillIn("host:{host}", { host: "" })).toBeUndefined();
    expect(fillIn(undefined, {})).toBeUndefined();
  });
});

describe("noJobQueue", () => {
  it("fails every call", async () => {
    await expect(noJobQueue.cancel({} as Tx, "x")).rejects.toThrow(/no job queue/);
  });
});

describe("lostJobMessage", () => {
  it("says to retry only what can be retried", () => {
    expect(lostJobMessage({ type: "vector_ingest", payload: {} })).toBe(
      "This job was interrupted before it finished. Retry it.",
    );
    expect(lostJobMessage({ type: "export", payload: {} })).toBe(
      "This job was interrupted before it finished. Start a new export instead.",
    );
    expect(lostJobMessage({ type: "noop", payload: {} }, { overdue: true })).toBe(
      "This job waited too long for its turn. Retry it.",
    );
  });
});
