/**
 * A layer's schedule (D-176) in words and as a form: when it runs, in UTC and in
 * the browser's own time, and what PUT /api/layers/:id/schedule is sent.
 */
import type { Layer, LayerSchedule, LayerScheduleInput, ScheduleEvery } from "../api/types.ts";

export const scheduleKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/schedule`;

/** Whether the layer can run on a schedule: uploads and registered tables, never remote layers. */
export const isSchedulable = (layer: Pick<Layer, "sourceType">) => layer.sourceType !== "remote";

export type ScheduleTime = Pick<LayerSchedule, "every" | "atMinute" | "atHour" | "onWeekday">;

/** ISO weekdays: Monday 1. */
export const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

const two = (n: number) => String(n).padStart(2, "0");
export const timeText = (hour: number, minute: number) => `${two(hour)}:${two(minute)}`;

/** "14:05" → its parts; null when it is not a time. */
export function parseTime(text: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

/** "Every Monday at 03:00 UTC". */
export function scheduleText({ every, atMinute, atHour, onWeekday }: ScheduleTime): string {
  if (every === null) return "Only when someone asks";
  if (every === "hour") {
    return atMinute === 0 ? "Every hour, on the hour (UTC)" : `Every hour at :${two(atMinute)} UTC`;
  }
  const day = every === "day" ? "Every day" : `Every ${WEEKDAYS[onWeekday - 1] ?? "week"}`;
  return `${day} at ${timeText(atHour, atMinute)} UTC`;
}

/** The first moment after `now` at which the schedule is due. */
export function nextOccurrence(time: ScheduleTime, now = new Date()): Date | null {
  if (time.every === null) return null;
  const next = new Date(now);
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(time.atMinute);
  if (time.every === "hour") {
    if (next <= now) next.setUTCHours(next.getUTCHours() + 1);
    return next;
  }
  next.setUTCHours(time.atHour);
  if (time.every === "week") {
    next.setUTCDate(next.getUTCDate() + ((time.onWeekday - (next.getUTCDay() || 7) + 7) % 7));
  }
  if (next <= now) next.setUTCDate(next.getUTCDate() + (time.every === "week" ? 7 : 1));
  return next;
}

/** The same time on the reader's clock: "Monday 10:00 your time"; null where it is the same as UTC. */
export function localTimeText(
  time: ScheduleTime,
  { now = new Date(), timeZone }: { now?: Date; timeZone?: string } = {},
): string | null {
  const next = nextOccurrence(time, now);
  if (!next) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(timeZone ? { timeZone } : {}),
  }).formatToParts(next);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  const hour = Number(part("hour"));
  const minute = Number(part("minute"));
  if (time.every === "hour") {
    return minute === time.atMinute ? null : `:${two(minute)} your time`;
  }
  const sameDay = part("weekday") === WEEKDAYS[(next.getUTCDay() || 7) - 1];
  if (sameDay && hour === time.atHour && minute === time.atMinute) return null;
  const clock = `${timeText(hour, minute)} your time`;
  return time.every === "week" ? `${part("weekday")} ${clock}` : clock;
}

/** An address for showing: without its query or sign-in, which may hold a secret. */
export function shownAddress(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}${parsed.search ? "?…" : ""}`;
  } catch {
    return "The address";
  }
}

/** Why an address can't be used, as far as the panel can tell; the server checks the rest. */
export function addressProblem(url: string): string | undefined {
  if (url.trim() === "") return "Enter an address.";
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return "Enter a full address, starting with https://.";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "Enter an address that starts with https:// or http://.";
  }
  return undefined;
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export interface ScheduleForm {
  url: string;
  headerName: string;
  /** Only what was typed now: a stored value never comes back. */
  headerValue: string;
  /** "" for only when someone asks. */
  every: ScheduleEvery | "";
  minute: string;
  /** "HH:MM", UTC. */
  time: string;
  weekday: string;
}

export type ScheduleErrors = Partial<
  Record<"url" | "headerName" | "headerValue" | "minute" | "time", string>
>;

export const formFor = (schedule: LayerSchedule | null): ScheduleForm => ({
  url: schedule?.url ?? "",
  headerName: schedule?.headerName ?? "",
  headerValue: "",
  every: schedule ? (schedule.every ?? "") : "day",
  minute: String(schedule?.atMinute ?? 0),
  time: timeText(schedule?.atHour ?? 3, schedule?.atMinute ?? 0),
  weekday: String(schedule?.onWeekday ?? 1),
});

/** When the form says it runs; null while its time is not complete. */
export function formTime(form: ScheduleForm): ScheduleTime | null {
  const base = { every: form.every || null, onWeekday: Number(form.weekday) };
  if (form.every === "hour") {
    const minute = form.minute.trim() === "" ? Number.NaN : Number(form.minute);
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    return { ...base, atHour: 0, atMinute: minute };
  }
  const time = parseTime(form.time);
  if (time) return { ...base, atHour: time.hour, atMinute: time.minute };
  return form.every === "" ? { ...base, atHour: 0, atMinute: 0 } : null;
}

/** Whether the stored header value can stay: it goes only to the address it was given for. */
export const keepsHeader = (form: ScheduleForm, stored: LayerSchedule | null): boolean =>
  stored?.hasHeader === true && form.url.trim() === stored.url;

/**
 * Whether the schedule is on once the form is saved: a new one, and one the
 * server stopped, which a save starts afresh. One that a person turned off stays off.
 */
export const enabledAfterSave = (stored: LayerSchedule | null): boolean =>
  stored === null || stored.enabled || stored.stopped;

/** The form as PUT is sent it, or what is wrong with it. */
export function scheduleInput(
  form: ScheduleForm,
  stored: LayerSchedule | null,
  withAddress: boolean,
): { ok: true; input: LayerScheduleInput } | { ok: false; errors: ScheduleErrors } {
  const errors: ScheduleErrors = {};
  const time = formTime(form);
  if (!time) {
    if (form.every === "hour") errors.minute = "Enter a minute from 0 to 59.";
    else errors.time = "Enter a time.";
  }
  let header: LayerScheduleInput["header"];
  if (withAddress) {
    const problem = addressProblem(form.url);
    if (problem) errors.url = problem;
    const name = form.headerName.trim();
    const value = form.headerValue.trim();
    if (name === "") {
      if (value !== "") errors.headerName = "Enter the header's name.";
      // Left out when there was none: only a real change of the header is sent.
      else if (stored?.headerName) header = null;
    } else if (!HEADER_NAME.test(name)) {
      errors.headerName = "This is not a valid header name.";
    } else if (value !== "") {
      header = { name, value };
    } else if (!keepsHeader(form, stored)) {
      errors.headerValue = stored?.hasHeader
        ? "Enter the value again: the stored one is only for the old address."
        : "Enter the header's value.";
    } else if (name !== stored?.headerName) {
      header = { name };
    }
  }
  if (!time || Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    input: {
      ...(withAddress ? { url: form.url.trim() } : {}),
      ...(header !== undefined ? { header } : {}),
      ...time,
      enabled: enabledAfterSave(stored),
    },
  };
}

/** A stored schedule as PUT takes it, to turn it on or off: the header is left out, so it stays. */
export const storedInput = (schedule: LayerSchedule, enabled: boolean): LayerScheduleInput => ({
  ...(schedule.url !== null ? { url: schedule.url } : {}),
  every: schedule.every,
  atMinute: schedule.atMinute,
  atHour: schedule.atHour,
  onWeekday: schedule.onWeekday,
  enabled,
});
