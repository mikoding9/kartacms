import { describe, expect, it, vi } from "vitest";
import { isRoutine, type JobEvent, JobEventHub, parseJobEvent } from "./events.js";

const EVENT: JobEvent = {
  id: "33333333-3333-4333-8333-333333333333",
  type: "vector_ingest",
  status: "running",
  progress: 0.5,
  createdBy: "11111111-1111-4111-8111-111111111111",
  layerId: null,
  uploadId: null,
  finishedAt: null,
  routine: false,
};

describe("parseJobEvent (D-145)", () => {
  it("reads the trigger's payload, keeping only the documented keys", () => {
    expect(parseJobEvent(JSON.stringify({ ...EVENT, extra: 1 }))).toEqual(EVENT);
  });

  it("says which changes aren't news: a schedule's work and each photo, once they went well", () => {
    const routine = (change: Partial<JobEvent>) =>
      parseJobEvent(JSON.stringify({ ...EVENT, routine: undefined, ...change }))?.routine;
    expect(routine({ status: "succeeded" })).toBe(false);
    expect(routine({ status: "succeeded", createdBy: null })).toBe(true);
    expect(routine({ status: "failed", createdBy: null })).toBe(false);
    expect(routine({ status: "succeeded", type: "attachment_process" })).toBe(true);
    expect(routine({ status: "running", type: "attachment_process" })).toBe(false);
    expect(routine({ status: "failed", type: "attachment_process" })).toBe(false);
    expect(routine({ status: "succeeded", type: "drop_uploaded_table" })).toBe(true);
    expect(routine({ status: "failed", type: "drop_uploaded_table" })).toBe(false);
    expect(isRoutine({ ...EVENT, status: "succeeded" })).toBe(false);
    // A zip that was read waits for the person who sent it, and nobody else (D-190).
    const read = { ...EVENT, status: "succeeded", type: "attachment_import_read" };
    expect(isRoutine(read)).toBe(false);
    expect(isRoutine(read, EVENT.createdBy)).toBe(false);
    expect(isRoutine(read, "someone else")).toBe(true);
    expect(isRoutine({ ...read, type: "attachment_import" }, "someone else")).toBe(false);
  });

  it("returns undefined for anything else", () => {
    for (const payload of [undefined, "", "not json", "null", "{}", '{"id":1}']) {
      expect(parseJobEvent(payload), String(payload)).toBeUndefined();
    }
    expect(parseJobEvent(JSON.stringify({ ...EVENT, progress: "half" }))).toBeUndefined();
  });
});

describe("JobEventHub (D-145)", () => {
  it("fans a change out to every subscriber until they unsubscribe", () => {
    const hub = new JobEventHub();
    const a = vi.fn();
    const b = vi.fn();
    const stopA = hub.subscribe(a);
    hub.subscribe(b);
    hub.publish(EVENT);
    stopA();
    hub.publish({ ...EVENT, status: "succeeded" });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenLastCalledWith({ ...EVENT, status: "succeeded" });
  });

  it("keeps going when one subscriber throws", () => {
    const log = vi.fn();
    const hub = new JobEventHub({ log });
    const after = vi.fn();
    hub.subscribe(() => {
      throw new Error("broken");
    });
    hub.subscribe(after);
    hub.publish(EVENT);
    expect(after).toHaveBeenCalledWith(EVENT);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("broken"));
  });

  it("starts without a listen URL and stays silent", async () => {
    const hub = new JobEventHub();
    await hub.start();
    expect(hub.listening).toBe(false);
    await hub.stop();
  });

  it("does not throw when the first connection fails, and retries", async () => {
    const log = vi.fn();
    const hub = new JobEventHub({ listenUrl: "postgresql://nobody@127.0.0.1:1/none", log });
    await hub.start();
    expect(hub.listening).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("retrying"));
    await hub.stop();
  });
});
