import { describe, expect, it } from "vitest";
import { ApiError } from "../errors.js";
import { OutboundError } from "../net/types.js";
import { SecretDecryptError } from "../secrets.js";
import { fileExtension } from "./file-type.js";
import { failureMessage } from "./runner.js";
import { nextRun, type Timing } from "./when.js";

describe("nextRun", () => {
  const at = (timing: Partial<Timing>, after: string) =>
    nextRun(
      { every: "day", atMinute: 0, atHour: 0, onWeekday: 1, ...timing },
      new Date(after),
    )?.toISOString();

  it("is the first time after, never the same moment", () => {
    expect(at({ every: "hour", atMinute: 15 }, "2026-12-24T10:14:59Z")).toBe(
      "2026-12-24T10:15:00.000Z",
    );
    expect(at({ every: "hour", atMinute: 15 }, "2026-12-24T10:15:00Z")).toBe(
      "2026-12-24T11:15:00.000Z",
    );
    expect(at({ every: "hour", atMinute: 15 }, "2026-12-31T23:50:00Z")).toBe(
      "2027-01-01T00:15:00.000Z",
    );
    expect(at({ atHour: 3, atMinute: 30 }, "2026-12-24T03:29:00Z")).toBe(
      "2026-12-24T03:30:00.000Z",
    );
    expect(at({ atHour: 3, atMinute: 30 }, "2026-12-24T03:30:00Z")).toBe(
      "2026-12-25T03:30:00.000Z",
    );
    expect(at({ every: null }, "2026-12-24T03:30:00Z")).toBeUndefined();
  });

  it("counts weekdays from Monday, across months and years", () => {
    // 24 December 2026 is a Thursday.
    expect(at({ every: "week", onWeekday: 4, atHour: 9 }, "2026-12-24T08:00:00Z")).toBe(
      "2026-12-24T09:00:00.000Z",
    );
    expect(at({ every: "week", onWeekday: 4, atHour: 9 }, "2026-12-24T09:00:00Z")).toBe(
      "2026-12-31T09:00:00.000Z",
    );
    expect(at({ every: "week", onWeekday: 7 }, "2026-12-24T09:00:00Z")).toBe(
      "2026-12-27T00:00:00.000Z",
    );
    expect(at({ every: "week", onWeekday: 5 }, "2026-12-31T09:00:00Z")).toBe(
      "2027-01-01T00:00:00.000Z",
    );
  });
});

describe("fileExtension", () => {
  const of = (asked: string, headers: Record<string, string> = {}, url = asked) =>
    fileExtension(asked, { url, headers: new Headers(headers) });

  it("goes by the address, then the given name, the final address and the type", () => {
    expect(of("https://a.example/Parcels.GPKG?token=x.csv")).toBe(".gpkg");
    expect(
      of("https://a.example/x.php", { "content-disposition": 'attachment; filename="a b.csv"' }),
    ).toBe(".csv");
    expect(
      of("https://a.example/x", {
        "content-disposition": "attachment; filename*=UTF-8''a%20b.zip",
      }),
    ).toBe(".zip");
    expect(of("https://a.example/latest", {}, "https://b.example/2026/roads.kmz?sig=1")).toBe(
      ".kmz",
    );
    expect(
      of("https://a.example/wfs?service=WFS", {
        "content-type": "application/geo+json; charset=utf-8",
      }),
    ).toBe(".geojson");
  });

  it("refuses a web page whatever its name, and what an upload doesn't take", () => {
    expect(() => of("https://a.example/a.geojson", { "content-type": "text/html" })).toThrow(
      /web page/,
    );
    expect(() => of("https://a.example/secret-path.exe")).toThrow(/can't be loaded/);
    expect(() => of("https://a.example/", { "content-type": "application/xml" })).toThrow(ApiError);
  });
});

describe("failureMessage", () => {
  it("says the same of a private host and of one that doesn't exist", () => {
    const blocked = failureMessage(new OutboundError("blocked_address", "x"), false);
    expect(failureMessage(new OutboundError("network", "x"), false)).toBe(blocked);
    expect(failureMessage(new OutboundError("network", "x"), true)).toMatch(/connection broke/);
  });

  it("names no team, and leaves other errors to the log", () => {
    const misfit = new ApiError(409, "columns_no_longer_fit", "Team Planners has a rule", {
      permissions: [{ teamName: "Planners" }],
    });
    expect(failureMessage(misfit, false)).not.toContain("Planners");
    expect(failureMessage(new SecretDecryptError(), false)).toMatch(/Set it again/);
    expect(
      failureMessage(new Error("Failed query … params: https://secret"), false),
    ).toBeUndefined();
  });
});
