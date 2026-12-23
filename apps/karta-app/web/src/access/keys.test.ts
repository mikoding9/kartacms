import { describe, expect, it } from "vitest";
import { expiresAtFor, keyFormBody } from "./keys.tsx";

const NOW = new Date(2026, 11, 21, 10, 0, 0);

describe("expiresAtFor", () => {
  it("gives null for never and a date-time for the presets", () => {
    expect(expiresAtFor("never", "", NOW)).toEqual({ ok: true, value: null });
    expect(expiresAtFor("30d", "", NOW)).toEqual({
      ok: true,
      value: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
    });
    expect(expiresAtFor("90d", "", NOW)).toEqual({
      ok: true,
      value: new Date(NOW.getTime() + 90 * 86_400_000).toISOString(),
    });
    expect(expiresAtFor("1y", "", NOW)).toEqual({
      ok: true,
      value: new Date(2027, 11, 21, 10, 0, 0).toISOString(),
    });
  });

  it("ends a chosen date at the end of that day, in the future and within 5 years", () => {
    expect(expiresAtFor("date", "2027-03-01", NOW)).toEqual({
      ok: true,
      value: new Date(2027, 2, 1, 23, 59, 59).toISOString(),
    });
    expect(expiresAtFor("date", "2026-12-21", NOW).ok).toBe(true);
    expect(expiresAtFor("date", "2026-12-20", NOW)).toEqual({
      ok: false,
      error: "Choose a date in the future.",
    });
    expect(expiresAtFor("date", "2032-01-01", NOW).ok).toBe(false);
    expect(expiresAtFor("date", "", NOW)).toEqual({ ok: false, error: "Choose a date." });
  });
});

describe("a key that writes (D-172)", () => {
  it("must expire, at most a year ahead", () => {
    expect(expiresAtFor("never", "", NOW, true).ok).toBe(false);
    expect(expiresAtFor("date", "2027-12-21", NOW, true).ok).toBe(true);
    expect(expiresAtFor("date", "2027-12-22", NOW, true)).toEqual({
      ok: false,
      error: "Choose a date at most a year ahead.",
    });
  });

  it("stays within the server's 366 days across a leap day", () => {
    const now = new Date(2027, 11, 21, 10, 0, 0);
    const limit = now.getTime() + 366 * 86_400_000;
    for (const [choice, date] of [
      ["1y", ""],
      ["date", "2028-12-20"],
    ] as const) {
      const result = expiresAtFor(choice, date, now, true);
      expect(result.ok && Date.parse(result.value ?? "") < limit).toBe(true);
    }
    expect(expiresAtFor("date", "2028-12-21", now, true).ok).toBe(false);
  });
});

describe("keyFormBody", () => {
  it("trims the name and checks it", () => {
    expect(keyFormBody({ name: "  QGIS ", expiry: "never", date: "" }, NOW)).toEqual({
      ok: true,
      body: { name: "QGIS", expiresAt: null },
    });
    expect(keyFormBody({ name: " ", expiry: "date", date: "" }, NOW)).toEqual({
      ok: false,
      errors: { name: "Give the key a name.", expiry: "Choose a date." },
    });
    expect(keyFormBody({ name: "x".repeat(101), expiry: "never", date: "" }, NOW).ok).toBe(false);
  });
});
