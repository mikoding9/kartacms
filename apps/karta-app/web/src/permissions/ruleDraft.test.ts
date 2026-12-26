import { validateRowRule } from "@karta/job-types/row-rule";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkDraft,
  draftToRule,
  errorsByNode,
  type GroupDraft,
  instantOfLocal,
  localTime,
  newGroup,
  ruleInWords,
  ruleToDraft,
  unwrapGeoJson,
} from "./ruleDraft.ts";

const ATTRS = [
  { name: "region", type: "text" },
  { name: "population", type: "integer" },
  { name: "open", type: "boolean" },
  { name: "built", type: "date" },
  { name: "tags", type: "text[]" },
];

const SQUARE = {
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ],
  ],
};

describe("ruleDraft", () => {
  it("turns typed values into constants by the attribute's kind", () => {
    const root: GroupDraft = {
      ...newGroup([
        { kind: "condition", id: "a", attr: "region", op: "in", value: "West, North ,," },
        { kind: "condition", id: "b", attr: "population", op: "ge", value: " 1000 " },
        { kind: "condition", id: "c", attr: "open", op: "eq", value: "false" },
        { kind: "condition", id: "d", attr: "tags", op: "is_null", value: "ignored" },
      ]),
      mode: "any",
    };
    const { rule } = draftToRule(root, ATTRS);
    expect(rule).toEqual({
      any: [
        { attr: "region", op: "in", values: ["West", "North"] },
        { attr: "population", op: "ge", value: 1000 },
        { attr: "open", op: "eq", value: false },
        { attr: "tags", op: "is_null" },
      ],
    });
    expect(validateRowRule(rule, ATTRS).ok).toBe(true);
  });

  it("negates a group with not, and reads a stored rule back", () => {
    const stored = {
      all: [
        { attr: "region", op: "eq", value: "West" },
        {
          not: {
            any: [
              { attr: "population", op: "lt", value: 10 },
              { op: "intersects", geometry: SQUARE },
            ],
          },
        },
      ],
    } as const;
    const draft = ruleToDraft(stored as never);
    expect(draftToRule(draft, ATTRS).rule).toEqual(stored);
  });

  it("puts each validator error on its node", () => {
    const root = newGroup([
      { kind: "condition", id: "ok", attr: "region", op: "eq", value: "West" },
      { kind: "condition", id: "bad", attr: "population", op: "gt", value: "lots" },
      {
        ...newGroup([
          { kind: "condition", id: "deep", attr: "built", op: "eq", value: "2024-02-30" },
        ]),
        id: "inner",
        not: true,
      },
    ]);
    const checked = checkDraft(root, ATTRS);
    expect(checked.ok).toBe(false);
    expect(checked.errors.get("bad")).toEqual(["Value must be a number"]);
    expect(checked.errors.get("deep")).toEqual(["Value must be a date, as YYYY-MM-DD"]);
    expect(checked.errors.has("ok")).toBe(false);
    expect(checked.paths.get("deep")).toBe("all[2].not.all[0]");
  });

  it("maps errors at a group or the whole rule to the group", () => {
    const paths = new Map([
      ["root", ""],
      ["g", "all[0]"],
    ]);
    const errors = errorsByNode(
      [
        { path: "", message: "has 51 conditions; at most 50 are allowed" },
        { path: "all[0].any", message: "must hold at least one condition" },
      ],
      paths,
    );
    expect(errors.get("root")).toEqual(["This has 51 conditions; at most 50 are allowed"]);
    expect(errors.get("g")).toEqual(["Group must hold at least one condition"]);
  });

  it("unwraps a Feature or a FeatureCollection of one", () => {
    expect(unwrapGeoJson(JSON.stringify(SQUARE))).toEqual({ geometry: SQUARE });
    expect(
      unwrapGeoJson(JSON.stringify({ type: "Feature", properties: {}, geometry: SQUARE })),
    ).toEqual({ geometry: SQUARE });
    expect(
      unwrapGeoJson(
        JSON.stringify({
          type: "FeatureCollection",
          features: [{ type: "Feature", properties: {}, geometry: SQUARE }],
        }),
      ),
    ).toEqual({ geometry: SQUARE });
    expect(unwrapGeoJson("{")).toEqual({ error: "This is not valid JSON." });
    expect(unwrapGeoJson(JSON.stringify({ type: "Point", coordinates: [0, 0] }))).toEqual({
      error: "Paste a Polygon or MultiPolygon, or a feature holding one.",
    });
    expect(unwrapGeoJson(JSON.stringify({ type: "FeatureCollection", features: [] }))).toEqual({
      error: "A FeatureCollection must hold exactly one feature.",
    });
  });

  it("reports pasted text that is not GeoJSON instead of the validator's message", () => {
    const root = newGroup([{ kind: "area", id: "area", text: "not json" }]);
    const checked = checkDraft(root, ATTRS);
    expect(checked.ok).toBe(false);
    expect(checked.errors.get("area")).toEqual(["This is not valid JSON."]);
  });
});

describe("a time in a rule (the server reads a time without a zone as UTC)", () => {
  const TIMES = [
    { name: "seen", type: "timestamp with time zone" },
    { name: "logged", type: "timestamp without time zone" },
  ];
  // UTC+7 all year, so that the reader's time is never the server's.
  beforeAll(() => {
    vi.stubEnv("TZ", "Asia/Jakarta");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("sends what was typed in the reader's zone as the instant", () => {
    const root = newGroup([
      { kind: "condition", id: "a", attr: "seen", op: "ge", value: "2026-05-01T12:00" },
      { kind: "condition", id: "b", attr: "seen", op: "lt", value: "2026-05-02T00:30:15" },
      // A column without a zone holds a clock's reading: sent as typed.
      { kind: "condition", id: "c", attr: "logged", op: "ge", value: "2026-05-01T12:00" },
    ]);
    const { rule } = draftToRule(root, TIMES);
    expect(rule).toEqual({
      all: [
        { attr: "seen", op: "ge", value: "2026-05-01T05:00:00Z" },
        { attr: "seen", op: "lt", value: "2026-05-01T17:30:15Z" },
        { attr: "logged", op: "ge", value: "2026-05-01T12:00" },
      ],
    });
    expect(validateRowRule(rule, TIMES).ok).toBe(true);
    // What is no time is left for the validator to refuse.
    expect(instantOfLocal("tomorrow")).toBeNull();
  });

  it("shows a stored time in the reader's zone, and one without a zone as the UTC it means", () => {
    expect(localTime("2026-05-01T05:00:00Z")).toBe("2026-05-01T12:00:00");
    expect(localTime("2026-05-01T12:00:00+07:00")).toBe("2026-05-01T12:00:00");
    expect(localTime("2026-05-01 12:00:00+0700")).toBe("2026-05-01T12:00:00");
    expect(localTime("2026-05-01T12:00:00.250-03")).toBe("2026-05-01T22:00:00.250");
    // As rules stored before this, or through the API: UTC to the server.
    expect(localTime("2026-05-01T12:00:00")).toBe("2026-05-01T19:00:00");
    expect(localTime("2026-05-01")).toBe("2026-05-01T07:00:00");
    expect(localTime("soon")).toBe("soon");
  });

  it("says a rule's times in the reader's zone, and names the zone once", () => {
    const rule = {
      all: [
        { attr: "seen", op: "ge", value: "2026-05-01T05:00:00Z" },
        { attr: "seen", op: "lt", value: "2026-05-01T17:30:15Z" },
        { attr: "seen", op: "in", values: ["2026-05-02T00:00:00Z"] },
        // A clock's reading, and text that only looks like a time: as they are.
        { attr: "logged", op: "ge", value: "2026-05-01T12:00:00" },
        { attr: "note", op: "eq", value: "2026-05-01T05:00:00Z" },
      ],
    } as never;
    const words = ruleInWords(rule, [...TIMES, { name: "note", type: "text" }]);
    expect(words).toBe(
      "seen ≥ “2026-05-01 12:00” and seen < “2026-05-02 00:30:15” and " +
        "seen is one of “2026-05-02 07:00” and logged ≥ “2026-05-01T12:00:00” and " +
        "note is “2026-05-01T05:00:00Z” (times in Asia/Jakarta)",
    );
    expect(words.match(/Asia\/Jakarta/g)).toHaveLength(1);
    // No time with a zone: no zone is named.
    expect(ruleInWords({ attr: "note", op: "eq", value: "a" } as never, TIMES)).toBe("note is “a”");
  });

  it("keeps a stored rule's meaning through the builder", () => {
    const stored = {
      all: [
        { attr: "seen", op: "ge", value: "2026-05-01T12:00:00" },
        { attr: "logged", op: "ge", value: "2026-05-01T12:00:00" },
      ],
    } as const;
    const draft = ruleToDraft(stored as never, TIMES);
    expect(draft.items.map((item) => (item.kind === "condition" ? item.value : null))).toEqual([
      "2026-05-01T19:00:00",
      "2026-05-01T12:00:00",
    ]);
    // The same moment, now said with its zone.
    expect(draftToRule(draft, TIMES).rule).toEqual({
      all: [
        { attr: "seen", op: "ge", value: "2026-05-01T12:00:00Z" },
        { attr: "logged", op: "ge", value: "2026-05-01T12:00:00" },
      ],
    });
  });
});
