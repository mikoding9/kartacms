import { describe, expect, it } from "vitest";
import { checkedFields, checkedName, MAX_FIELDS } from "./field-names.js";

const codeOf = (work: () => unknown): string => {
  try {
    work();
  } catch (e) {
    return (e as { code: string }).code;
  }
  return "ok";
};

describe("the name of a field (D-178)", () => {
  it.each([
    ["name", "name"],
    ["  Type of use ", "Type of use"],
    ['a "b" c; drop table x', 'a "b" c; drop table x'],
    ["Straßen-Nr. (alt)", "Straßen-Nr. (alt)"],
    ["$typed", "$typed"],
    ["ж".repeat(31), "ж".repeat(31)],
    ["a".repeat(63), "a".repeat(63)],
  ])("takes %j", (given, name) => {
    expect(checkedName(given)).toBe(name);
  });

  it.each([
    "",
    "   ",
    "a".repeat(64),
    // 32 letters, 64 bytes.
    "ж".repeat(32),
    "a{b",
    "a}b",
    "a\nb",
    "a\u0000b",
    "a\u0085b",
    "a\ud800b",
    "ctid",
    "xmin",
    "$type",
    "$id",
    "__karta_geom",
  ])("refuses %j", (given) => {
    expect(codeOf(() => checkedName(given))).toBe("invalid_field_name");
  });
});

describe("the fields of an empty layer (D-179)", () => {
  const text = (name: string) => ({ name, type: "text" as const });

  it("trims names and keeps the order", () => {
    expect(checkedFields([text(" b "), text("a")])).toEqual([text("b"), text("a")]);
    expect(checkedFields([])).toEqual([]);
  });

  it("refuses the same name twice, whatever the case, and the table's own columns", () => {
    expect(codeOf(() => checkedFields([text("Name"), text("name ")]))).toBe("field_name_taken");
    expect(codeOf(() => checkedFields([text("karta_fid")]))).toBe("field_name_taken");
    expect(codeOf(() => checkedFields([text("Geom")]))).toBe("field_name_taken");
  });

  it("takes 200 fields and no more", () => {
    const fields = Array.from({ length: MAX_FIELDS + 1 }, (_, i) => text(`f${i}`));
    expect(checkedFields(fields.slice(1))).toHaveLength(MAX_FIELDS);
    expect(codeOf(() => checkedFields(fields))).toBe("too_many_fields");
  });
});
