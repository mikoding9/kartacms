import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NoticeEvents, type NoticeKind } from "./events.js";

const MINUTE = 60_000;
let status: { stalled: boolean; workerStalled: boolean } | undefined;
let looks: number;
let notices: NoticeEvents;

beforeEach(() => {
  vi.useFakeTimers();
  status = { stalled: false, workerStalled: false };
  looks = 0;
  notices = new NoticeEvents({
    background: {
      async get() {
        looks++;
        if (!status) throw new Error("the database is away");
        return { ...status, lastRoundAt: null, workerSeenAt: null };
      },
    },
  });
});
afterEach(() => void vi.useRealTimers());

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function hear(...kinds: NoticeKind[]) {
  const heard: NoticeKind[] = [];
  return { heard, stop: notices.subscribe(kinds, (kind) => heard.push(kind)) };
}

it("passes on what the database names, to those who can ask for it", () => {
  const admin = hear("schedules", "webhooks", "background");
  const publisher = hear("schedules");
  for (const payload of ["webhooks", "schedules", "else", "", undefined]) notices.receive(payload);
  expect(admin.heard).toEqual(["webhooks", "schedules"]);
  expect(publisher.heard).toEqual(["schedules"]);
  admin.stop();
  notices.receive("webhooks");
  expect(admin.heard).toHaveLength(2);
});

it("looks at the background work once a minute for all, and only while an admin is there", async () => {
  hear("schedules");
  await pass(5 * MINUTE);
  expect(looks).toBe(0);
  const admins = [hear("background"), hear("background"), hear("background")];
  await pass(5 * MINUTE);
  expect(looks).toBe(6);
  for (const { stop } of admins) stop();
  await pass(5 * MINUTE);
  expect(looks).toBe(6);
});

it("tells when the work stops and when it is back, and not in between", async () => {
  const { heard } = hear("background");
  await pass(2 * MINUTE);
  expect(heard).toEqual([]);
  status = { stalled: true, workerStalled: false };
  await pass(3 * MINUTE);
  expect(heard).toEqual(["background"]);
  // An error says nothing about the work.
  status = undefined;
  await pass(2 * MINUTE);
  expect(heard).toHaveLength(1);
  status = { stalled: false, workerStalled: false };
  await pass(2 * MINUTE);
  expect(heard).toHaveLength(2);
});
