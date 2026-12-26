import { describe, expect, it } from "vitest";
import { isMissingRun, runStateOf } from "./hatchet.js";
import { noJobQueue } from "./queue.js";
import { lostJobMessage, notStartedMessage } from "./service.js";

const answer = (status: number, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data },
  });

describe("the state of a Hatchet run (D-155)", () => {
  it("maps every status, and throws on one it does not know", () => {
    expect(["QUEUED", "RUNNING"].map(runStateOf)).toEqual(["active", "active"]);
    expect(["COMPLETED", "FAILED", "CANCELLED"].map(runStateOf)).toEqual([
      "ended",
      "ended",
      "cancelled",
    ]);
    for (const status of ["EVICTED", "", undefined, null, {}, "constructor"]) {
      expect(() => runStateOf(status)).toThrow(/unknown run status/);
    }
  });

  it("takes only Hatchet's own 404 for a missing run", () => {
    expect(isMissingRun(answer(404, { message: "not found" }))).toBe(true);
    // A gateway's JSON, the page of a proxy, or nothing at all.
    expect(isMissingRun(answer(404, { message: "Not Found" }))).toBe(false);
    expect(isMissingRun(answer(404, { message: "no Route matched with those values" }))).toBe(
      false,
    );
    expect(isMissingRun(answer(404, { errors: [{ description: "not found" }] }))).toBe(false);
    expect(isMissingRun(answer(404, "<html>Not found</html>"))).toBe(false);
    expect(isMissingRun(answer(404, undefined))).toBe(false);
    for (const status of [400, 401, 403, 429, 500, 502]) {
      expect(isMissingRun(answer(status, { message: "not found" })), String(status)).toBe(false);
    }
    expect(isMissingRun(new Error("connect ECONNREFUSED"))).toBe(false);
    expect(isMissingRun(null)).toBe(false);
  });

  it("cannot be asked where there is no queue", async () => {
    await expect(noJobQueue.runState("x")).rejects.toThrow(/no job queue/);
  });
});

describe("the message of a job that could not start", () => {
  it("says what to do, and nothing of the reason", () => {
    expect(notStartedMessage({ type: "vector_ingest", payload: {} })).toBe(
      "The job could not start, because the job service did not take it. Retry the job in a few minutes. If it goes on, ask whoever runs this server to look up this job in the server's log.",
    );
    expect(notStartedMessage({ type: "export", payload: {} })).toMatch(
      /Start a new export instead\./,
    );
    expect(notStartedMessage({ type: "export", payload: {} })).not.toMatch(/retry/i);
  });
});

describe("the message of a lost job (D-155)", () => {
  const job = (type: string, hatchetRunId: string | null, payload: unknown = {}) =>
    lostJobMessage({ type, payload, hatchetRunId });

  it("says to retry only what can be retried", () => {
    expect(job("vector_ingest", "r")).toBe("The run was lost before it finished. Retry the job.");
    expect(job("vector_ingest", null)).toBe("The job's start could not be confirmed. Retry it.");
    expect(job("tile_cache_purge", "r", { layer_id: "x" })).toMatch(/Retry the job\.$/);
    expect(job("export", null)).toBe(
      "The job's start could not be confirmed. Start a new export instead.",
    );
    for (const type of ["export", "cleanup", "tile_cache_purge"]) {
      expect(job(type, "r"), type).not.toMatch(/retry/i);
    }
  });
});
