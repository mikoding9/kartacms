import { describe, expect, it } from "vitest";
import { isTransientConnectError, waitForDatabase } from "./wait.js";

const err = (code: string, message = code) => Object.assign(new Error(message), { code });

/** A fake clock: sleeping moves time forward. */
function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

describe("waitForDatabase", () => {
  it("returns once PostgreSQL answers, logging the wait once", async () => {
    const failures = [err("ECONNREFUSED"), err("57P03"), err("ENOTFOUND")];
    const logs: string[] = [];
    const c = clock();
    await waitForDatabase("postgresql://u:secret@db/k", {
      ...c,
      log: (m) => logs.push(m),
      connect: async () => {
        const next = failures.shift();
        if (next) throw next;
      },
    });
    expect(failures).toHaveLength(0);
    expect(logs).toEqual([
      "Waiting for PostgreSQL (ECONNREFUSED), up to 120 s.",
      "PostgreSQL answers.",
    ]);
    expect(logs.join(" ")).not.toContain("secret");
  });

  it("does not wait on errors that waiting cannot fix", async () => {
    let attempts = 0;
    const refused = err("28P01", "password authentication failed");
    await expect(
      waitForDatabase("x", {
        ...clock(),
        connect: async () => {
          attempts++;
          throw refused;
        },
      }),
    ).rejects.toBe(refused);
    expect(attempts).toBe(1);
  });

  it("gives up with the last error after the timeout", async () => {
    const c = clock();
    let attempts = 0;
    await expect(
      waitForDatabase("x", {
        ...c,
        timeoutMs: 20_000,
        connect: async () => {
          attempts++;
          throw err("ECONNREFUSED");
        },
      }),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(c.now()).toBeLessThanOrEqual(20_000);
    expect(attempts).toBeGreaterThan(3);
  });
});

describe("isTransientConnectError", () => {
  it("tells transient errors from final ones", () => {
    expect(isTransientConnectError(err("EAI_AGAIN"))).toBe(true);
    expect(isTransientConnectError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isTransientConnectError(new Error("timeout expired"))).toBe(true);
    expect(isTransientConnectError(err("3D000", 'database "karta" does not exist'))).toBe(false);
    expect(isTransientConnectError(undefined)).toBe(false);
  });
});
