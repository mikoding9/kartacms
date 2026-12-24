/** Shared with the worker: tests/test_field_names.py runs the same cases. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { styleColumns } from "./columns.js";

interface StyleCase {
  name: string;
  columns: string[];
  spec: unknown;
  renamed: unknown;
}

const { from, to, cases } = JSON.parse(
  readFileSync(
    new URL("../../../../../packages/schemas/rules/fixtures/style_fields.json", import.meta.url),
    "utf8",
  ),
) as { from: string; to: string; cases: StyleCase[] };

describe("the fields a style names (D-178)", () => {
  it.each(cases)("$name", ({ columns, spec, renamed }) => {
    expect([...styleColumns(spec)].sort()).toEqual([...columns].sort());
    const after = columns.map((c) => (c === from ? to : c));
    expect([...styleColumns(renamed)].sort()).toEqual(after.sort());
  });
});
