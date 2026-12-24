import { describe, expect, it } from "vitest";
import type { LayerSchedule } from "../api/types.ts";
import {
  formFor,
  localTimeText,
  nextOccurrence,
  type ScheduleTime,
  scheduleInput,
  scheduleText,
  shownAddress,
  storedInput,
} from "./schedule.ts";

const time = (overrides: Partial<ScheduleTime> = {}): ScheduleTime => ({
  every: "day",
  atMinute: 0,
  atHour: 3,
  onWeekday: 1,
  ...overrides,
});

const stored: LayerSchedule = {
  url: "https://data.example.org/roads.gpkg?key=s3cret",
  headerName: "Authorization",
  hasHeader: true,
  every: "day",
  atMinute: 0,
  atHour: 3,
  onWeekday: 1,
  enabled: true,
  stopped: false,
  nextRunAt: null,
  lastRunAt: null,
  endedAt: null,
  lastStatus: null,
  lastError: null,
  failures: 0,
  jobId: null,
  setBy: null,
};

// A Thursday.
const NOW = new Date("2026-12-24T10:20:30Z");

describe("a schedule in words (D-176)", () => {
  it("says when it runs, in UTC", () => {
    expect(scheduleText(time({ every: "hour" }))).toBe("Every hour, on the hour (UTC)");
    expect(scheduleText(time({ every: "hour", atMinute: 5 }))).toBe("Every hour at :05 UTC");
    expect(scheduleText(time())).toBe("Every day at 03:00 UTC");
    expect(scheduleText(time({ every: "week", onWeekday: 7 }))).toBe("Every Sunday at 03:00 UTC");
    expect(scheduleText(time({ every: null }))).toBe("Only when someone asks");
  });

  it("finds the next run, today or later", () => {
    const next = (overrides: Partial<ScheduleTime>) =>
      nextOccurrence(time(overrides), NOW)?.toISOString();
    expect(next({ every: "hour", atMinute: 20 })).toBe("2026-12-24T11:20:00.000Z");
    expect(next({ every: "hour", atMinute: 21 })).toBe("2026-12-24T10:21:00.000Z");
    expect(next({ atHour: 11 })).toBe("2026-12-24T11:00:00.000Z");
    expect(next({ atHour: 3 })).toBe("2026-12-25T03:00:00.000Z");
    expect(next({ every: "week", onWeekday: 4 })).toBe("2026-12-31T03:00:00.000Z");
    expect(next({ every: "week", onWeekday: 7 })).toBe("2026-12-27T03:00:00.000Z");
    expect(next({ every: "week", onWeekday: 1 })).toBe("2026-12-28T03:00:00.000Z");
    expect(next({ every: null })).toBeUndefined();
  });

  it("says the same in the reader's time, with the day where it differs", () => {
    const local = (overrides: Partial<ScheduleTime>, timeZone: string) =>
      localTimeText(time(overrides), { now: NOW, timeZone });
    expect(local({}, "Asia/Jakarta")).toBe("10:00 your time");
    expect(local({ every: "week" }, "America/New_York")).toBe("Sunday 22:00 your time");
    expect(local({ every: "hour", atMinute: 15 }, "Asia/Kolkata")).toBe(":45 your time");
    expect(local({ every: "hour", atMinute: 15 }, "Asia/Jakarta")).toBeNull();
    expect(local({}, "UTC")).toBeNull();
    expect(local({ every: null }, "Asia/Jakarta")).toBeNull();
  });

  it("shows an address without what may be secret in it", () => {
    expect(shownAddress(stored.url ?? "")).toBe("https://data.example.org/roads.gpkg?…");
    expect(shownAddress("https://me:pw@example.org/a.zip")).toBe("https://example.org/a.zip");
    expect(shownAddress("nonsense")).toBe("The address");
  });
});

describe("the schedule form", () => {
  const form = formFor(stored);

  it("starts without the header's value, and leaves the header out to keep it", () => {
    expect(form.headerValue).toBe("");
    const checked = scheduleInput(form, stored, true);
    expect(checked).toEqual({
      ok: true,
      input: {
        url: stored.url,
        every: "day",
        atMinute: 0,
        atHour: 3,
        onWeekday: 1,
        enabled: true,
      },
    });
  });

  it("keeps the value under a new name, and removes the header with its name", () => {
    const renamed = scheduleInput({ ...form, headerName: "X-Key" }, stored, true);
    expect(renamed.ok && renamed.input.header).toEqual({ name: "X-Key" });
    const removed = scheduleInput({ ...form, headerName: "" }, stored, true);
    expect(removed.ok && removed.input.header).toBeNull();
  });

  it("asks for the value again on any change of the address", () => {
    const moved = { ...form, url: "https://data.example.org/rivers.gpkg" };
    const checked = scheduleInput(moved, stored, true);
    expect(!checked.ok && checked.errors.headerValue).toMatch(/only for the old address/);
    const again = scheduleInput({ ...moved, headerValue: "Bearer x" }, stored, true);
    expect(again.ok && again.input.header).toEqual({ name: "Authorization", value: "Bearer x" });
  });

  it("leaves the header out when there was none and none is given", () => {
    const bare = { ...stored, headerName: null, hasHeader: false };
    const checked = scheduleInput(formFor(bare), bare, true);
    expect(checked.ok && checked.input).not.toHaveProperty("header");
  });

  it("keeps a schedule off that a person turned off, and starts a stopped one", () => {
    const enabled = (schedule: LayerSchedule) => {
      const checked = scheduleInput(formFor(schedule), schedule, true);
      return checked.ok && checked.input.enabled;
    };
    expect(enabled({ ...stored, enabled: false })).toBe(false);
    expect(enabled({ ...stored, enabled: false, stopped: true })).toBe(true);
    expect(enabled(stored)).toBe(true);
  });

  it("names what is wrong", () => {
    const errors = (change: Partial<typeof form>) => {
      const checked = scheduleInput({ ...form, ...change }, stored, true);
      return checked.ok ? {} : checked.errors;
    };
    expect(errors({ url: "" })).toHaveProperty("url", "Enter an address.");
    expect(errors({ url: "ftp://example.org/a.zip" })).toHaveProperty("url");
    expect(errors({ headerName: "not valid" })).toHaveProperty("headerName");
    expect(errors({ headerName: "", headerValue: "x" })).toHaveProperty("headerName");
    expect(errors({ time: "" })).toHaveProperty("time");
    expect(errors({ every: "hour", minute: "" })).toHaveProperty("minute");
    expect(errors({ every: "", time: "" })).toEqual({});
  });

  it("sends a registered table no address", () => {
    const checked = scheduleInput(formFor(null), null, false);
    expect(checked).toEqual({
      ok: true,
      input: { every: "day", atMinute: 0, atHour: 3, onWeekday: 1, enabled: true },
    });
  });

  it("turns a stored schedule off without touching its header", () => {
    expect(storedInput(stored, false)).not.toHaveProperty("header");
    expect(storedInput(stored, false)).toMatchObject({ url: stored.url, enabled: false });
  });
});
