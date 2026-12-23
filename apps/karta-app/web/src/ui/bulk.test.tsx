import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client.ts";
import { findToast, renderAt } from "../test/utils.tsx";
import { BULK_CONCURRENCY, runBulk } from "./bulk.tsx";
import { clearToastsForTests } from "./toast.tsx";

const WORDS = { past: "Deleted", verb: "delete", noun: ["upload", "uploads"] } as const;

afterEach(() => {
  clearToastsForTests();
  cleanup();
});

describe("runBulk (D-145)", () => {
  it("runs a few at a time and sums up in one toast", async () => {
    renderAt("/", <div />);
    let running = 0;
    let most = 0;
    const after = vi.fn();
    const result = await runBulk(
      [1, 2, 3, 4, 5, 6, 7],
      async () => {
        running++;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
      },
      WORDS,
      after,
    );
    expect(result).toEqual({ done: 7, failed: 0 });
    expect(most).toBe(BULK_CONCURRENCY);
    expect(after).toHaveBeenCalledOnce();
    await findToast("Deleted 7 uploads.");
  });

  it("reports a partial failure with the first error", async () => {
    renderAt("/", <div />);
    const result = await runBulk(
      [1, 2, 3, 4, 5],
      async (n) => {
        if (n % 2 === 0) throw new ApiError(409, "busy", "The upload is still processing.");
      },
      WORDS,
    );
    expect(result).toEqual({ done: 3, failed: 2 });
    await findToast("Deleted 3 of 5 uploads; 2 failed");
    await findToast("The upload is still processing.");
  });

  it("lets the caller word the failures, with the items they belong to", async () => {
    renderAt("/", <div />);
    await runBulk(
      ["a", "b", "c"],
      async (name) => {
        if (name !== "b") throw new ApiError(409, "busy", "Busy.");
      },
      WORDS,
      undefined,
      (failures) => `Kept: ${failures.map(({ item }) => item).join(", ")}`,
    );
    await findToast("Deleted 1 of 3 uploads; 2 failed");
    await findToast("Kept: a, c");
  });

  it("says nothing worked when every call fails", async () => {
    renderAt("/", <div />);
    await runBulk(
      [1],
      async () => {
        throw new ApiError(500, "x", "Server error.");
      },
      WORDS,
    );
    await findToast("Could not delete 1 upload");
  });
});
