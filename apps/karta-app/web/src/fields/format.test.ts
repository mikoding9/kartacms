import { describe, expect, it } from "vitest";
import type { FieldFormat } from "../api/types.ts";
import { type FieldView, formatField, formatLine, orderFields } from "./format.ts";

const EN = { locale: "en-US", timeZone: "UTC" };
const number = (format?: FieldFormat): FieldView => ({
  name: "n",
  kind: "number",
  ...(format && { format }),
});
const text = (display?: "link" | "image"): FieldView => ({
  name: "t",
  kind: "text",
  ...(display && { display }),
});
const date = (
  kind: "date" | "timestamp" | "timestamptz",
  style: "short" | "medium" | "long" | "iso",
): FieldView => ({ name: "d", kind, format: { date: style } });
/** Intl puts a narrow no-break space before AM and PM. */
const spaces = (value: string) => value.replace(/\s/g, " ");

describe("formatField without settings", () => {
  it("shows the value as stored", () => {
    for (const field of [undefined, number(), text()]) {
      expect(formatField(1234.5678, field)).toEqual({ text: "1234.5678", isNull: false });
      expect(formatField("https://example.org", field)).toEqual({
        text: "https://example.org",
        isNull: false,
      });
      expect(formatField({ a: [1] }, field).text).toBe('{"a":[1]}');
      expect(formatField(false, field).text).toBe("false");
      expect(formatField(null, field)).toEqual({ text: "—", isNull: true });
      expect(formatField(undefined, field)).toEqual({ text: "—", isNull: true });
    }
  });

  it("ignores settings that do not suit the kind", () => {
    const all = { decimals: 1, thousands: true, prefix: "€", date: "long" } as const;
    expect(formatField("1234.56", { name: "a", kind: "text", format: all }).text).toBe("1234.56");
    expect(formatField(true, { name: "a", kind: "boolean", format: all }).text).toBe("true");
    expect(formatField("2026-12-23", { name: "a", kind: "date", format: { decimals: 1 } })).toEqual(
      { text: "2026-12-23", isNull: false },
    );
    expect(
      formatField("https://example.org", { name: "a", kind: "uuid", display: "link" }).href,
    ).toBeUndefined();
  });
});

describe("formatField for numbers", () => {
  it("rounds for display and keeps the stored value", () => {
    expect(formatField(1234.5678, number({ decimals: 2 }), EN)).toEqual({
      text: "1234.57",
      isNull: false,
      full: "1234.5678",
    });
    expect(formatField(3, number({ decimals: 2 }), EN)).toEqual({ text: "3.00", isNull: false });
    expect(formatField(-0.2, number({ decimals: 0 }), EN).text).toBe("0");
    expect(formatField(1e-7, number({ decimals: 2 }), EN)).toMatchObject({
      text: "0.00",
      full: "1e-7",
    });
  });

  it("separates thousands in the reader's language, keeping every decimal", () => {
    expect(formatField(1234567.125, number({ thousands: true }), EN)).toEqual({
      text: "1,234,567.125",
      isNull: false,
    });
    expect(
      formatField(1234.5, number({ thousands: true, decimals: 1 }), { locale: "de" }).text,
    ).toBe("1.234,5");
    expect(formatField(0.1, number({ thousands: true }), EN).text).toBe("0.1");
  });

  it("reads numbers written as strings", () => {
    expect(formatField("1234.50", number({ thousands: true, decimals: 1 }), EN)).toEqual({
      text: "1,234.5",
      isNull: false,
    });
    // A numeric with more digits than a double, rounded to a few of them.
    expect(formatField("3.33333333333333333333", number({ decimals: 2 }), EN)).toMatchObject({
      text: "3.33",
      full: "3.33333333333333333333",
    });
  });

  it("puts prefix and suffix around the value, spaces included", () => {
    expect(formatField(12.5, number({ prefix: "€ ", suffix: " ha" }), EN).text).toBe("€ 12.5 ha");
    expect(formatField(null, number({ suffix: " ha" })).text).toBe("—");
    expect(formatField("", number({ suffix: " ha" })).text).toBe("");
  });

  it("shows what a double cannot hold, or is no number, as stored", () => {
    const field = number({ thousands: true, decimals: 2, suffix: " m" });
    expect(formatField("9007199254740993", field, EN).text).toBe("9007199254740993 m");
    expect(formatField("12345678901234567890.12", field, EN).text).toBe(
      "12345678901234567890.12 m",
    );
    expect(formatField(1e21, field, EN).text).toBe("1e+21 m");
    expect(formatField("NaN", field, EN).text).toBe("NaN m");
    expect(formatField("n/a", field, EN).text).toBe("n/a m");
    expect(formatField("0.1234567890123456789", number({ thousands: true }), EN).text).toBe(
      "0.1234567890123456789",
    );
  });
});

describe("formatField for dates", () => {
  it("never shifts a date by a zone", () => {
    for (const timeZone of ["Pacific/Honolulu", "Pacific/Kiritimati"]) {
      const options = { locale: "en-US", timeZone };
      expect(formatField("2026-12-23", date("date", "long"), options)).toEqual({
        text: "December 23, 2026",
        isNull: false,
        full: "2026-12-23",
      });
      expect(formatField("2026-12-23", date("date", "iso"), options).text).toBe("2026-12-23");
    }
    expect(formatField("2026-12-23T00:00:00Z", date("date", "short"), EN).text).toBe("12/23/26");
  });

  it("keeps a timestamp without a zone on its own clock", () => {
    const options = { locale: "en-US", timeZone: "Asia/Jakarta" };
    for (const value of ["2026-12-23 10:00:00", "2026-12-23T10:00:00.123"]) {
      expect(spaces(formatField(value, date("timestamp", "medium"), options).text)).toBe(
        "Dec 23, 2026, 10:00 AM",
      );
      expect(formatField(value, date("timestamp", "iso"), options).text).toBe(
        "2026-12-23T10:00:00",
      );
    }
  });

  it("converts only a timestamptz to the reader's zone, from either form", () => {
    const options = { locale: "en-US", timeZone: "Asia/Jakarta" };
    for (const value of [
      "2026-12-23 20:00:00+00",
      "2026-12-23T20:00:00Z",
      "2026-12-23T15:00:00.5-05:00",
      "2026-12-24 01:30:00+0530",
    ]) {
      expect(spaces(formatField(value, date("timestamptz", "medium"), options).text)).toBe(
        "Dec 24, 2026, 3:00 AM",
      );
      expect(formatField(value, date("timestamptz", "iso"), options).text).toBe(
        "2026-12-24T03:00:00+07:00",
      );
    }
    expect(
      formatField("2026-07-01T00:15:00Z", date("timestamptz", "iso"), {
        timeZone: "America/St_Johns",
      }).text,
    ).toBe("2026-06-30T21:45:00-02:30");
  });

  it("shows what it cannot read as stored", () => {
    for (const value of ["2026-02-31", "yesterday", "infinity", "0044-03-15 BC", "12026-01-01"]) {
      expect(formatField(value, date("date", "long"), EN)).toEqual({ text: value, isNull: false });
    }
    expect(formatField("2026-12-23 25:00:00", date("timestamp", "long"), EN).text).toBe(
      "2026-12-23 25:00:00",
    );
    // No offset: the moment is unknown.
    expect(formatField("2026-12-23 10:00:00", date("timestamptz", "long"), EN).text).toBe(
      "2026-12-23 10:00:00",
    );
    expect(formatField(1766484000, date("timestamptz", "long"), EN).text).toBe("1766484000");
  });
});

describe("formatField for links and images", () => {
  it("links http and https addresses, keeping the text", () => {
    expect(formatField("HTTP://Example.org/a b", text("link"))).toEqual({
      text: "HTTP://Example.org/a b",
      isNull: false,
      href: "http://example.org/a%20b",
    });
  });

  it("takes images from https only", () => {
    expect(formatField("https://example.org/a.png", text("image"))).toEqual({
      text: "https://example.org/a.png",
      isNull: false,
      href: "https://example.org/a.png",
      image: "https://example.org/a.png",
    });
    expect(formatField("http://example.org/a.png", text("image"))).toEqual({
      text: "http://example.org/a.png",
      isNull: false,
    });
  });

  it.each([
    "javascript:alert(1)",
    " javascript:alert(1)",
    "java\nscript:alert(1)",
    "JAVASCRIPT://example.org/%0aalert(1)",
    "data:text/html,<script>alert(1)</script>",
    "data:image/svg+xml,<svg/>",
    "//example.org/a.png",
    "/a.png",
    "https:example.org",
    "https:\\\\example.org",
    "https://",
    "blob:https://example.org/1",
    "file:///etc/passwd",
    "example.org",
    "see https://example.org",
  ])("leaves %j as text", (value) => {
    expect(formatField(value, text("link"))).toEqual({ text: value, isNull: false });
    expect(formatField(value, text("image"))).toEqual({ text: value, isNull: false });
  });
});

describe("orderFields", () => {
  it("puts the configured names first, then the rest, each once", () => {
    const fields = ["c", "gone", "a", "c"].map((name): FieldView => ({ name, kind: "text" }));
    expect(orderFields(["a", "b", "c", "d"], fields)).toEqual(["c", "a", "b", "d"]);
    expect(orderFields(["b", "a"], [])).toEqual(["b", "a"]);
  });
});

describe("the labels of choices (D-180)", () => {
  const field = (kind: "text" | "number", value: string | number): FieldView => ({
    name: "f",
    kind,
    format: { suffix: " ha" },
    rules: { choices: [{ value, label: "Good" }, { value: "2" }] },
  });

  it("stand in for the value, which stays in the tooltip", () => {
    const good = { text: "Good", isNull: false, full: "a" };
    expect(formatField("a", field("text", "a"))).toEqual(good);
    expect(formatField("A", field("text", "a")).text).toBe("A");
    expect(formatField(1.5, field("number", "1.50")).text).toBe("Good");
    expect(formatField("-1.5", field("number", 1.5)).text).toBe("-1.5 ha");
    expect(formatField(2, field("number", 1)).text).toBe("2 ha");
  });

  it("are not guessed for a number that lost digits on its way", () => {
    expect(formatField(2 ** 53, field("number", "9007199254740992")).text).not.toBe("Good");
    expect(formatField("9007199254740993", field("number", "9007199254740993")).text).toBe("Good");
  });
});

describe("address templates (D-188)", () => {
  const field = (kind: "text" | "number", more: Partial<FieldView> = {}): FieldView => ({
    name: "f",
    kind,
    display: "link",
    template: "https://example.org/a/{value}?v={value}",
    ...more,
  });

  it("lead to the value's own place, and the text stays the value", () => {
    expect(formatField("Oak/1 ?#", field("text"))).toEqual({
      text: "Oak/1 ?#",
      isNull: false,
      href: "https://example.org/a/Oak%2F1%20%3F%23?v=Oak%2F1%20%3F%23",
    });
    const image = field("text", { display: "image", template: "https://example.org/{value}.jpg" });
    expect(formatField("7", image)).toMatchObject({
      href: "https://example.org/7.jpg",
      image: "https://example.org/7.jpg",
    });
    // The value is never the whole address then.
    expect(formatField("https://evil.example", image).image).toBe(
      "https://example.org/https%3A%2F%2Fevil.example.jpg",
    );
  });

  it("use the stored number, while a format or a label shows it otherwise", () => {
    const formatted = field("number", { format: { thousands: true, prefix: "No. " } });
    expect(formatField(12345, formatted, EN)).toEqual({
      text: "No. 12,345",
      isNull: false,
      href: "https://example.org/a/12345?v=12345",
    });
    const labelled = field("text", { rules: { choices: [{ value: "a", label: "Good" }] } });
    expect(formatField("a", labelled)).toEqual({
      text: "Good",
      full: "a",
      isNull: false,
      href: "https://example.org/a/a?v=a",
    });
    const { template: _none, ...own } = labelled;
    expect(formatField("a", own)).toEqual({ text: "Good", full: "a", isNull: false });
  });

  it("need a whole number that lost no digits", () => {
    const href = (value: unknown) => formatField(value, field("number")).href;
    expect(href(-5)).toBe("https://example.org/a/-5?v=-5");
    expect(href("9007199254740993")).toContain("/9007199254740993?");
    expect(href(2 ** 53 - 1)).toContain("/9007199254740991?");
    for (const value of [2 ** 53, 1e21, 1.5, "1.0", "1e3", "NaN", ""]) {
      expect(href(value)).toBeUndefined();
    }
  });

  it("are nothing for other kinds, or without a value or a usable template", () => {
    const { template: _none, ...bare } = field("number");
    expect(formatField(5, bare)).toEqual({ text: "5", isNull: false });
    expect(formatField("..", field("text"))).toEqual({ text: "..", isNull: false });
    expect(formatField("2026-12-24", { ...field("text"), kind: "date" }).href).toBeUndefined();
    for (const template of ["https://{value}/", "http://example.org/{value}"]) {
      expect(formatField("a", field("text", { display: "image", template })).href).toBeUndefined();
    }
  });
});

describe("Markdown (D-189)", () => {
  it("is the stored text, and one line without marks where only that fits", () => {
    const field: FieldView = { name: "f", kind: "text", display: "markdown" };
    expect(formatField("# A\n\n*b*", field)).toEqual({
      text: "# A\n\n*b*",
      isNull: false,
      markdown: true,
    });
    expect(formatLine("# A\n\n*b*", field)).toBe("A");
    expect(formatLine("# A", text())).toBe("# A");
  });
});

describe("a number stored in 4 bytes", () => {
  it.each([
    [Math.fround(5.2), "5.2"],
    [Math.fround(8.61), "8.61"],
    [Math.fround(-0.1), "-0.1"],
    [5.199999809265, "5.199999809265"],
    [0.5, "0.5"],
    [1 / 3, "0.3333333333333333"],
    [1234567, "1234567"],
  ])("shows %s as %s", (value, text) => {
    expect(formatField(value, undefined).text).toBe(text);
  });
});
