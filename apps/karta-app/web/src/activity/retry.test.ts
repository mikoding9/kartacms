import { expect, test } from "vitest";
import { canRetryJob } from "./shared.js";

test("a layer's first making can be tried again, a later one is run from its page (D-253)", () => {
  expect(canRetryJob({ type: "recipe_run", status: "failed", layerId: null })).toBe(true);
  expect(canRetryJob({ type: "recipe_run", status: "failed", layerId: "l1" })).toBe(false);
  expect(canRetryJob({ type: "vector_ingest", status: "failed", layerId: "l1" })).toBe(true);
  expect(canRetryJob({ type: "vector_ingest", status: "succeeded", layerId: "l1" })).toBe(false);
});
