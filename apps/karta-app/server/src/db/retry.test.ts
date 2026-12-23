import { DatabaseError } from "pg";
import { describe, expect, it } from "vitest";
import type { Db } from "./client.js";
import { transact } from "./retry.js";

function failing(code: string, times: number) {
  let runs = 0;
  const db = {
    transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      runs++;
      if (runs <= times) {
        const error = new DatabaseError("refused", 0, "error");
        error.code = code;
        // As drizzle wraps the driver's.
        throw new Error("Failed query", { cause: error });
      }
      return work({});
    },
  } as unknown as Db;
  return { db, runs: () => runs };
}

describe("transact", () => {
  it("runs the work again after a deadlock, twice at most", async () => {
    const twice = failing("40P01", 2);
    expect(await transact(twice.db, async () => "done")).toBe("done");
    expect(twice.runs()).toBe(3);
    const always = failing("40P01", 9);
    await expect(transact(always.db, async () => "done")).rejects.toThrow("Failed query");
    expect(always.runs()).toBe(3);
  });

  it("leaves every other error alone", async () => {
    const other = failing("23505", 1);
    await expect(transact(other.db, async () => "done")).rejects.toThrow("Failed query");
    expect(other.runs()).toBe(1);
  });
});
