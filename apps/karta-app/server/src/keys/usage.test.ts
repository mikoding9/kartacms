import { describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client.js";
import { createKeyUsage } from "./usage.js";

function setup() {
  let at = 0;
  const where = vi.fn(async (_condition: unknown) => {});
  const log = vi.fn();
  const db = { update: () => ({ set: () => ({ where }) }) } as unknown as Db;
  const usage = createKeyUsage(db, { log, now: () => at });
  return { usage, where, log, wait: (ms: number) => (at += ms) };
}

describe("createKeyUsage (D-198)", () => {
  it("writes nothing while keys are used, then all of them together", async () => {
    const { usage, where } = setup();
    for (let i = 0; i < 1000; i++) usage.used(i % 2 ? "a" : "b");
    expect(where).not.toHaveBeenCalled();
    await usage.flush();
    expect(where).toHaveBeenCalledTimes(1);
    await usage.stop();
  });

  it("writes a key again only after ten minutes", async () => {
    const { usage, where, wait } = setup();
    usage.used("a");
    await usage.flush();
    wait(9 * 60_000);
    usage.used("a");
    await usage.flush();
    expect(where).toHaveBeenCalledTimes(1);
    wait(60_000);
    usage.used("a");
    await usage.stop();
    expect(where).toHaveBeenCalledTimes(2);
  });

  it("tries again after a failure, which it logs", async () => {
    const { usage, where, log } = setup();
    where.mockRejectedValueOnce(new Error("gone"));
    usage.used("a");
    await usage.flush();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("gone"));
    await usage.stop();
    expect(where).toHaveBeenCalledTimes(2);
  });
});
