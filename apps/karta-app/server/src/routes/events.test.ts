import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { type JobEvent, JobEventHub } from "../jobs/events.js";
import { NoticeEvents } from "../notices/events.js";
import { eventRoutes, jobVisibleTo } from "./events.js";

const ADMIN: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "a@example.test",
  name: "A",
  role: "admin",
  isAdmin: true,
  teams: [],
};
const EDITOR: CurrentUser = {
  ...ADMIN,
  id: "22222222-2222-4222-8222-222222222222",
  role: "editor",
  isAdmin: false,
};

const PUBLISHER: CurrentUser = {
  ...EDITOR,
  id: "33333333-3333-4333-8333-333333333333",
  role: "publisher",
};

const job = (id: string, createdBy: string | null): JobEvent => ({
  id,
  type: "export",
  status: "succeeded",
  progress: 1,
  createdBy,
  layerId: null,
  uploadId: null,
  finishedAt: "2026-12-23T00:00:00.000Z",
  routine: false,
});

const aborts: AbortController[] = [];
afterEach(() => {
  for (const controller of aborts.splice(0)) controller.abort();
});

function make(user: CurrentUser, hub: JobEventHub | undefined, pingMs = 60_000, options = {}) {
  const app = new Hono<AuthEnv>();
  app.use("*", async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route("/api", eventRoutes(hub, { pingMs, ...options }));
  return app;
}

/** Opens the stream and returns a reader of its text, cancelled after the test. */
async function open(app: Hono<AuthEnv>) {
  const controller = new AbortController();
  aborts.push(controller);
  const res = await app.request("/api/events", { signal: controller.signal });
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no body");
  const decoder = new TextDecoder();
  let text = "";
  /** Reads until `needle` has arrived; fails after a second. */
  const until = async (needle: string) => {
    const deadline = Date.now() + 1000;
    while (!text.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; got ${text}`);
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  };
  // A client that goes away cancels the body, as @hono/node-server does on a closed socket.
  return { res, until, text: () => text, cancel: () => reader.cancel() };
}

describe("jobVisibleTo (D-145)", () => {
  it("shows admins every job, others only their own", () => {
    expect(jobVisibleTo(ADMIN, job("j1", EDITOR.id))).toBe(true);
    expect(jobVisibleTo(ADMIN, job("j1", null))).toBe(true);
    expect(jobVisibleTo(EDITOR, job("j1", EDITOR.id))).toBe(true);
    expect(jobVisibleTo(EDITOR, job("j1", ADMIN.id))).toBe(false);
    expect(jobVisibleTo(EDITOR, job("j1", null))).toBe(false);
  });
});

describe("GET /api/events (D-145)", () => {
  it("opens an event stream with a retry, then sends job changes", async () => {
    const hub = new JobEventHub();
    const stream = await open(make(ADMIN, hub));
    expect(stream.res.status).toBe(200);
    expect(stream.res.headers.get("content-type")).toContain("text/event-stream");
    await stream.until("retry: 5000");
    expect(stream.text()).toContain("event: ping");
    hub.publish(job("33333333-3333-4333-8333-333333333333", EDITOR.id));
    const text = await stream.until("event: job");
    expect(text).toContain("id: 33333333-3333-4333-8333-333333333333");
    expect(text).toContain(`"status":"succeeded"`);
  });

  it("tells who sent a zip of photos that it was read, and others only in passing (D-190)", async () => {
    const hub = new JobEventHub();
    const read = { ...job("j-read", EDITOR.id), type: "attachment_import_read" };
    const [own, admin] = [await open(make(EDITOR, hub)), await open(make(ADMIN, hub))];
    await own.until("retry: 5000");
    await admin.until("retry: 5000");
    hub.publish(read);
    expect(await own.until("event: job")).toContain('"routine":false');
    expect(await admin.until("event: job")).toContain('"routine":true');
  });

  it("names a list of the bell only to those who can ask for it (D-278)", async () => {
    const hub = new JobEventHub();
    const background = { get: async () => ({}) as never };
    const notices = new NoticeEvents({ background });
    const streams = await Promise.all(
      [ADMIN, PUBLISHER, EDITOR].map((user) => open(make(user, hub, 60_000, { notices }))),
    );
    for (const stream of streams) await stream.until("event: live");
    notices.receive("webhooks");
    notices.receive("schedules");
    notices.receive("schedules");
    hub.publish({ ...job("last", null), createdBy: ADMIN.id });
    hub.publish({ ...job("last", null), createdBy: PUBLISHER.id });
    hub.publish({ ...job("last", null), createdBy: EDITOR.id });
    const told = [];
    for (const stream of streams) {
      const text = await stream.until("event: job");
      told.push([...text.matchAll(/event: notice\ndata: (.*)/g)].map((match) => match[1]));
    }
    expect(told).toEqual([['{"of":"webhooks"}', '{"of":"schedules"}'], ['{"of":"schedules"}'], []]);
  });

  it("ends when the server stops, also one opened after that", async () => {
    const hub = new JobEventHub();
    const app = make(ADMIN, hub);
    const stream = await open(app);
    await stream.until("retry: 5000");
    await hub.stop();
    // Resolves at the end of the stream, and would time out before it.
    await stream.until("the end");
    await (await open(app)).until("the end");
  });

  it("leaves nothing on the server's stop signal when a stream closes", async () => {
    const signal = new AbortController().signal;
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");
    const source = { stopping: signal, subscribe: () => () => {} };
    const stream = await open(make(ADMIN, source as unknown as JobEventHub));
    await stream.until("retry: 5000");
    await stream.cancel();
    await vi.waitFor(() => expect(removed).toHaveBeenCalledTimes(1));
    expect(removed.mock.calls[0]?.[1]).toBe(added.mock.calls[0]?.[1]);
  });

  it("sends a non-admin only the jobs they started", async () => {
    const hub = new JobEventHub();
    const stream = await open(make(EDITOR, hub));
    await stream.until("retry: 5000");
    hub.publish(job("not-mine", ADMIN.id));
    hub.publish(job("system", null));
    hub.publish(job("mine", EDITOR.id));
    const text = await stream.until("id: mine");
    expect(text).not.toContain("not-mine");
    expect(text).not.toContain("id: system");
  });

  it("sends a publisher the jobs of the layers they manage now (D-169)", async () => {
    const hub = new JobEventHub();
    let managed = ["L1"];
    const stream = await open(
      make(PUBLISHER, hub, 60_000, {
        personNow: async () => PUBLISHER,
        managedOf: async (_user: CurrentUser, ids: string[]) =>
          new Set(ids.filter((id) => managed.includes(id))),
      }),
    );
    await stream.until("retry: 5000");
    hub.publish({ ...job("managed", ADMIN.id), layerId: "L1" });
    hub.publish({ ...job("unmanaged", ADMIN.id), layerId: "L2" });
    await stream.until("id: managed");
    managed = [];
    hub.publish({ ...job("lost", ADMIN.id), layerId: "L1" });
    hub.publish(job("mine", PUBLISHER.id));
    const text = await stream.until("id: mine");
    expect(text).not.toContain("unmanaged");
    expect(text).not.toContain("id: lost");
  });

  it("follows a lost role before the next job, and ends without the person", async () => {
    const hub = new JobEventHub();
    let now: CurrentUser | null = ADMIN;
    const stream = await open(make(ADMIN, hub, 60_000, { personNow: async () => now }));
    await stream.until("retry: 5000");
    hub.publish(job("as-admin", EDITOR.id));
    await stream.until("id: as-admin");
    now = { ...ADMIN, role: "editor", isAdmin: false };
    hub.publish(job("after-demotion", EDITOR.id));
    hub.publish(job("own", ADMIN.id));
    expect(await stream.until("id: own")).not.toContain("after-demotion");
    now = null;
    hub.publish(job("after-sign-out", ADMIN.id));
    // `until` returns at the stream's end.
    expect(await stream.until("nothing more")).not.toContain("after-sign-out");
  });

  it("pings on its interval, and sends pings only without a source", async () => {
    const stream = await open(make(ADMIN, undefined, 20));
    await stream.until("retry: 5000");
    const first = stream.text().split("event: ping").length;
    await stream.until("event: ping\ndata: {}\n\nevent: ping");
    expect(stream.text().split("event: ping").length).toBeGreaterThan(first);
    expect(stream.text()).not.toContain("event: job");
  });

  it("says whether job changes reach it, at the start and when that changes (D-276)", async () => {
    let tell = () => {};
    const unwatched = vi.fn();
    const source = {
      listening: false,
      subscribe: () => () => {},
      onListening: (listener: () => void) => {
        tell = listener;
        return unwatched;
      },
    };
    const stream = await open(make(EDITOR, source as unknown as JobEventHub));
    await stream.until('event: live\ndata: {"live":false}');
    source.listening = true;
    tell();
    await stream.until('event: live\ndata: {"live":true}');
    await stream.cancel();
    await vi.waitFor(() => expect(unwatched).toHaveBeenCalledTimes(1));
  });

  it("says live again when a slow client has lost changes (D-276)", async () => {
    const hub = new JobEventHub();
    const source = {
      listening: true,
      subscribe: (listener: (event: JobEvent) => void) => hub.subscribe(listener),
    };
    const stream = await open(make(ADMIN, source as unknown as JobEventHub));
    await stream.until('{"live":true}');
    for (let n = 0; n <= 501; n++) hub.publish(job(`j${n}`, null));
    const text = await stream.until("id: j501\n");
    expect(text).not.toContain("id: j0\n");
    expect(text.split('{"live":true}')).toHaveLength(3);
  });

  it("is not live without a source", async () => {
    const stream = await open(make(ADMIN, undefined));
    expect(await stream.until("event: live")).toContain('{"live":false}');
  });

  it("unsubscribes when the client goes away", async () => {
    const hub = new JobEventHub();
    let subscribers = 0;
    const counting = {
      subscribe: (listener: (event: JobEvent) => void) => {
        subscribers++;
        const stop = hub.subscribe(listener);
        return () => {
          subscribers--;
          stop();
        };
      },
    };
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      c.set("user", ADMIN);
      await next();
    });
    app.route("/api", eventRoutes(counting, { pingMs: 10 }));
    const stream = await open(app);
    await stream.until("retry: 5000");
    expect(subscribers).toBe(1);
    await stream.cancel();
    const deadline = Date.now() + 1000;
    while (subscribers > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(subscribers).toBe(0);
  });
});
