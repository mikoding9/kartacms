import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SNAPSHOT_DIR, SNAPSHOTS, snapshotText } from "./snapshot.js";

describe("committed OpenAPI documents (D-109)", () => {
  it.each(SNAPSHOTS)(
    "openapi/$file matches the code; run `pnpm openapi` after changing the API",
    ({ file, group }) => {
      const url = new URL(file, SNAPSHOT_DIR);
      expect(existsSync(url), `openapi/${file} is missing`).toBe(true);
      expect(readFileSync(url, "utf8")).toBe(snapshotText(group));
    },
  );
});
