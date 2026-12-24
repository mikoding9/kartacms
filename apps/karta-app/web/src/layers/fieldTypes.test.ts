import { describe, expect, it } from "vitest";
import { fieldNameProblem } from "./fieldTypes.ts";

describe("fieldNameProblem", () => {
  it("takes what a person would type", () => {
    for (const name of ["name", " Height (m) ", "Straße", "名前", "a".repeat(63)]) {
      expect(fieldNameProblem(name, ["other"])).toBeUndefined();
    }
  });

  it("refuses empty, long, reserved and taken names", () => {
    expect(fieldNameProblem("  ", [])).toBe("Enter a name.");
    expect(fieldNameProblem("a".repeat(64), [])).toMatch(/too long/);
    // 22 characters, 66 bytes.
    expect(fieldNameProblem("名".repeat(22), [])).toMatch(/too long/);
    expect(fieldNameProblem("a{b}", [])).toMatch(/can't hold/);
    expect(fieldNameProblem("ctid", [])).toMatch(/reserved/);
    expect(fieldNameProblem("__karta_x", [])).toMatch(/reserved/);
    expect(fieldNameProblem("NAME", ["name"])).toBe("There is already a column called “name”.");
  });
});
