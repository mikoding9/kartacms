import { describe, expect, it } from "vitest";
import {
  containsRule,
  datetimeRule,
  equalityRule,
  ParamError,
  type ParamLayer,
  queryableAttributes,
} from "./params.js";

const LAYER: ParamLayer = {
  geometryColumn: "geom",
  timeAttribute: "seen",
  attributes: [
    { name: "id", type: "integer" },
    { name: "big", type: "bigint" },
    { name: "price", type: "numeric(10,2)" },
    { name: "name", type: "text" },
    { name: "code", type: "character varying(10)" },
    { name: "active", type: "boolean" },
    { name: "opened", type: "date" },
    { name: "seen", type: "timestamp with time zone" },
    { name: "local", type: "timestamp without time zone" },
    { name: "uid", type: "uuid" },
    { name: "tags", type: "jsonb" },
    { name: "labels", type: "text[]" },
    { name: "limit", type: "integer" },
    { name: "f", type: "text" },
  ],
};

const withTime = (timeAttribute: string | null): ParamLayer => ({ ...LAYER, timeAttribute });

describe("equalityRule", () => {
  it("parses by kind", () => {
    expect(equalityRule(LAYER, "id", "7")).toEqual({ attr: "id", op: "eq", value: "7" });
    // Kept as text: bound and cast to numeric, so no digit is lost.
    expect(equalityRule(LAYER, "big", "9223372036854775807")).toMatchObject({
      value: "9223372036854775807",
    });
    expect(equalityRule(LAYER, "price", "-1.5e2")).toMatchObject({ value: "-1.5e2" });
    expect(equalityRule(LAYER, "active", "TRUE")).toMatchObject({ value: true });
    expect(equalityRule(LAYER, "active", "false")).toMatchObject({ value: false });
    expect(equalityRule(LAYER, "opened", "2024-02-29")).toMatchObject({ value: "2024-02-29" });
    expect(equalityRule(LAYER, "seen", "2024-05-01T12:00:00Z")).toMatchObject({
      value: "2024-05-01T12:00:00Z",
    });
    expect(equalityRule(LAYER, "name", " a b ")).toMatchObject({ value: " a b " });
    expect(equalityRule(LAYER, "code", "x")).toMatchObject({ value: "x" });
    const uuid = "11111111-2222-3333-4444-555555555555";
    expect(equalityRule(LAYER, "uid", uuid)).toMatchObject({ value: uuid });
  });

  it("refuses values that do not parse, and attributes that cannot be filtered", () => {
    const cases: [string, string][] = [
      ["id", "seven"],
      ["id", ""],
      ["price", "NaN"],
      ["price", "Infinity"],
      ["active", "yes"],
      ["opened", "2023-02-29"],
      ["opened", "2024-05-01T00:00:00Z"],
      ["seen", "yesterday"],
      ["seen", "2024-05-01T25:00:00Z"],
      ["uid", "not-a-uuid"],
      ["tags", "{}"],
      ["labels", "a"],
      ["geom", "x"],
      ["missing", "x"],
    ];
    for (const [attr, text] of cases) {
      expect(() => equalityRule(LAYER, attr, text), `${attr}=${text}`).toThrow(ParamError);
    }
  });
});

describe("containsRule", () => {
  it("is for text only", () => {
    expect(containsRule(LAYER, "name", "ber")).toEqual({
      attr: "name",
      op: "contains",
      value: "ber",
    });
    expect(() => containsRule(LAYER, "id", "1")).toThrow(ParamError);
    expect(() => containsRule(LAYER, "name", "x".repeat(201))).toThrow(ParamError);
  });
});

describe("datetimeRule", () => {
  const T = "2024-05-01T12:00:00Z";
  const U = "2024-06-01T00:00:00+02:00";

  it("gives eq for a date-time instant on a timestamp", () => {
    expect(datetimeRule(LAYER, T)).toEqual({ all: [{ attr: "seen", op: "eq", value: T }] });
  });

  it("gives the whole day for a date instant on a timestamp", () => {
    expect(datetimeRule(LAYER, "2024-05-01")).toEqual({
      all: [
        { attr: "seen", op: "ge", value: "2024-05-01T00:00:00Z" },
        { attr: "seen", op: "le", value: "2024-05-01T23:59:59.999999Z" },
      ],
    });
  });

  it("compares dates on a date attribute", () => {
    expect(datetimeRule(withTime("opened"), T)).toEqual({
      all: [{ attr: "opened", op: "eq", value: "2024-05-01" }],
    });
    expect(datetimeRule(withTime("opened"), `2024-01-01/${T}`)).toEqual({
      all: [
        { attr: "opened", op: "ge", value: "2024-01-01" },
        { attr: "opened", op: "le", value: "2024-05-01" },
      ],
    });
  });

  it("reads every interval form", () => {
    const both = {
      all: [
        { attr: "seen", op: "ge", value: T },
        { attr: "seen", op: "le", value: U },
      ],
    };
    expect(datetimeRule(LAYER, `${T}/${U}`)).toEqual(both);
    expect(datetimeRule(LAYER, `../${U}`)).toEqual({ all: [{ attr: "seen", op: "le", value: U }] });
    expect(datetimeRule(LAYER, `/${U}`)).toEqual({ all: [{ attr: "seen", op: "le", value: U }] });
    expect(datetimeRule(LAYER, `${T}/..`)).toEqual({ all: [{ attr: "seen", op: "ge", value: T }] });
    expect(datetimeRule(LAYER, `${T}/`)).toEqual({ all: [{ attr: "seen", op: "ge", value: T }] });
    expect(datetimeRule(LAYER, "../..")).toBeNull();
    expect(datetimeRule(LAYER, "2024-01-01/2024-01-31")).toEqual({
      all: [
        { attr: "seen", op: "ge", value: "2024-01-01T00:00:00Z" },
        { attr: "seen", op: "le", value: "2024-01-31T23:59:59.999999Z" },
      ],
    });
  });

  it("matches everything without a time attribute (D-088), but still checks the value", () => {
    expect(datetimeRule(withTime(null), T)).toBeNull();
    expect(datetimeRule(withTime("name"), T)).toBeNull();
    expect(() => datetimeRule(withTime(null), "soon")).toThrow(ParamError);
  });

  it("refuses malformed values", () => {
    for (const bad of [
      "",
      "2024-05-01T12:00Z", // seconds are required
      "2024-05-01T12:00:00", // so is an offset
      "2024-13-01",
      "2024-05-01T12:00:00Z/2024-05-01T11:00:00Z",
      "a/b",
      `${T}/${T}/${T}`,
    ]) {
      expect(() => datetimeRule(LAYER, bad), bad).toThrow(ParamError);
    }
  });
});

describe("queryableAttributes", () => {
  it("leaves out other kinds and reserved names", () => {
    expect(queryableAttributes(LAYER).map((a) => a.name)).toEqual([
      "id",
      "big",
      "price",
      "name",
      "code",
      "active",
      "opened",
      "seen",
      "local",
      "uid",
    ]);
  });
});
