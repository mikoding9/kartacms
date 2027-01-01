import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportJson, Job } from "../api/types.ts";
import { RequireSession } from "../auth/RequireSession.tsx";
import { ADMIN, EDITOR, findToast, PUBLISHER, renderAt, stubFetch } from "../test/utils.tsx";
import { clearToastsForTests } from "../ui/toast.tsx";
import { resetJobEventsForTests } from "./events.ts";
import { FakeEventSource, jobEvent, stubEventSource } from "./fakeEventSource.ts";
import {
  NotificationBell,
  resetNotificationsForTests,
  seenKey,
  withStalledBackground,
} from "./NotificationBell.tsx";

const SEEN = "2026-12-20T12:00:00.000Z";

function job(overrides: Partial<Job>): Job {
  return {
    id: "j1",
    type: "vector_ingest",
    status: "succeeded",
    progress: 1,
    layerId: null,
    layerIds: [],
    uploadId: null,
    result: null,
    error: null,
    attempts: 1,
    createdAt: "2026-12-21T10:00:00Z",
    startedAt: "2026-12-21T10:00:01Z",
    finishedAt: "2026-12-21T10:01:00Z",
    createdBy: { id: "u1", name: "Ada" },
    ...overrides,
  };
}

function exportItem(overrides: Partial<ExportJson>): ExportJson {
  return {
    id: "e1",
    jobId: null,
    layer: { id: "l1", slug: "roads", title: "Roads" },
    format: "geojson",
    crs: "EPSG:4326",
    filters: null,
    filtersText: null,
    attributes: null,
    filename: "roads.geojson",
    size: 100,
    featureCount: 3,
    status: "succeeded",
    progress: 1,
    error: null,
    requestedBy: null,
    createdAt: "2026-12-21T10:00:00Z",
    expiresAt: "2026-12-28T10:00:00Z",
    stale: false,
    downloadable: true,
    downloadBlocked: null,
    ...overrides,
  };
}

function renderBell(path = "/") {
  return renderAt(
    path,
    <RequireSession>
      <NotificationBell collapsed={false} />
    </RequireSession>,
  );
}

beforeEach(() => {
  localStorage.clear();
  stubEventSource();
});

afterEach(() => {
  cleanup();
  clearToastsForTests();
  resetJobEventsForTests();
  resetNotificationsForTests();
  vi.unstubAllGlobals();
});

describe("NotificationBell (D-145)", () => {
  it("lists every finished job for admins, counts the unread, and marks them read", async () => {
    localStorage.setItem(seenKey(ADMIN.id), SEEN);
    const { calls } = stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": {
        body: {
          jobs: [
            job({ id: "j1", subject: "City parks" }),
            job({ id: "j2", status: "failed", error: "Bad file\nmore", type: "export" }),
            job({ id: "j3", finishedAt: "2026-12-19T10:00:00Z" }),
          ],
          total: 3,
        },
      },
    });
    renderBell();
    const bell = await screen.findByRole("button", { name: "Notifications, 2 unread" });
    const url = new URL(calls.find((call) => call.path === "/api/jobs")?.url ?? "", "http://x");
    expect(url.searchParams.get("sort")).toBe("-finished");
    expect(url.searchParams.get("status")).toBe("succeeded,failed");
    expect(url.searchParams.get("mine")).toBeNull();
    // What schedules did without trouble stays out (D-176).
    expect(url.searchParams.get("routine")).toBe("false");

    const user = userEvent.setup();
    await user.click(bell);
    const list = await screen.findByRole("list", { name: "Finished work" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(items[0] as HTMLElement).getByRole("link")).toHaveAttribute("href", "/jobs/j1");
    expect(items[0]).toHaveTextContent("Data loadedCity parks");
    expect(items[1]).toHaveTextContent("Export failed");
    expect(items[1]).toHaveTextContent("Bad file");
    expect(within(list).getAllByText("Unread")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Mark all read" }));
    expect(within(list).queryAllByText("Unread")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument();
    expect((localStorage.getItem(seenKey(ADMIN.id)) ?? "") > SEEN).toBe(true);
  });

  it("lists the jobs the server gives a publisher, each leading to its page (D-169)", async () => {
    localStorage.setItem(seenKey(PUBLISHER.id), SEEN);
    const { calls } = stubFetch({
      "GET /api/me": { body: { user: PUBLISHER } },
      "GET /api/jobs": { body: { jobs: [job({ id: "j1" })], total: 1 } },
    });
    renderBell();
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Notifications, 1 unread" }));
    const list = await screen.findByRole("list", { name: "Finished work" });
    expect(within(list).getByRole("link")).toHaveAttribute("href", "/jobs/j1");
    expect(calls.some((call) => call.path === "/api/exports")).toBe(false);
    expect(calls.some((call) => call.path === "/api/webhooks")).toBe(false);
    expect(calls.some((call) => call.path === "/api/background")).toBe(false);
  });

  it("lists other users' own exports, not jobs, and starts with nothing unread", async () => {
    const { calls } = stubFetch({
      "GET /api/me": { body: { user: EDITOR } },
      "GET /api/exports": {
        body: {
          exports: [exportItem({ createdAt: new Date(Date.now() - 60_000).toISOString() })],
          total: 1,
        },
      },
    });
    renderBell();
    const bell = await screen.findByRole("button", { name: "Notifications" });
    expect(calls.some((call) => call.path === "/api/jobs")).toBe(false);
    const url = new URL(calls.find((call) => call.path === "/api/exports")?.url ?? "", "http://x");
    expect(url.searchParams.get("status")).toBe("succeeded,failed");
    // The first visit starts the clock.
    expect(localStorage.getItem(seenKey(EDITOR.id))).not.toBeNull();

    await userEvent.setup().click(bell);
    const link = await screen.findByRole("link", { name: /Export of Roads is ready/ });
    expect(link).toHaveAttribute("href", "/files/exports");
  });

  it("toasts once when the user's own job ends, and not for someone else's", async () => {
    localStorage.setItem(seenKey(ADMIN.id), SEEN);
    stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    renderBell("/layers");
    await screen.findByRole("button", { name: "Notifications" });
    const source = FakeEventSource.latest();
    act(() => {
      source.emit("job", jobEvent({ id: "other", status: "failed", createdBy: "someone" }));
      source.emit("job", jobEvent({ id: "mine", status: "succeeded", createdBy: ADMIN.id }));
      source.emit("job", jobEvent({ id: "mine", status: "succeeded", createdBy: ADMIN.id }));
    });
    const toast = await findToast("Data loaded");
    expect(toast).toBeInTheDocument();
    expect(screen.getAllByText("Data loaded")).toHaveLength(1);
    expect(screen.queryByText("Loading data failed")).toBeNull();
    expect(screen.getByRole("link", { name: "View job" })).toHaveAttribute("href", "/jobs/mine");
  });

  it("says nothing of a photo that was processed, and tells of one that failed (D-186)", async () => {
    localStorage.setItem(seenKey(ADMIN.id), SEEN);
    const { calls } = stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    renderBell("/layers");
    await screen.findByRole("button", { name: "Notifications" });
    const asked = () => calls.filter((call) => call.path === "/api/jobs").length;
    const before = asked();
    const source = FakeEventSource.latest();
    const photo = { type: "attachment_process", createdBy: ADMIN.id };
    act(() => {
      for (const id of ["p1", "p2", "p3"]) {
        source.emit("job", jobEvent({ ...photo, id, status: "succeeded", routine: true }));
      }
    });
    expect(asked()).toBe(before);
    // Another routine job may take an old failure off the list: no toast, but a new list.
    const reload = { type: "vector_ingest", createdBy: null, status: "succeeded", routine: true };
    act(() => source.emit("job", jobEvent({ ...reload, id: "r1" })));
    await vi.waitFor(() => expect(asked()).toBe(before + 1));
    expect(screen.queryByText("Data loaded")).toBeNull();
    act(() => source.emit("job", jobEvent({ ...photo, id: "p4", status: "failed" })));
    expect(await findToast("Processing a photo or PDF failed")).toBeInTheDocument();
    expect(screen.queryByText("Photo or PDF processed")).toBeNull();
  });

  describe("many photos from a zip (D-190)", () => {
    const layerOf = { "GET /api/layers/l1": { body: { layer: { id: "l1", title: "Trees" } } } };
    const read = {
      type: "attachment_import_read",
      layerId: "l1",
      createdBy: ADMIN.id,
      status: "succeeded",
    } as const;

    /** The bell at `path`, told that the zip was read; the layer's newest import is `newest`. */
    async function told(path: string, newest: object, event: Record<string, unknown> = read) {
      localStorage.setItem(seenKey(ADMIN.id), SEEN);
      const { calls } = stubFetch({
        ...layerOf,
        "GET /api/me": { body: { user: ADMIN } },
        "GET /api/jobs": { body: { jobs: [], total: 0 } },
        "GET /api/layers/l1/attachment-imports": { body: { imports: [{ id: "i1", ...newest }] } },
      });
      renderBell(path);
      await screen.findByRole("button", { name: "Notifications" });
      act(() => FakeEventSource.latest().emit("job", jobEvent(event)));
      return calls;
    }

    it("says that they are ready to check, and leads there", async () => {
      await told("/maps", { status: "preview", error: null });
      expect(await findToast("The photos for Trees are ready to check")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Check them" })).toHaveAttribute(
        "href",
        "/layers/l1/photos/i1",
      );
    });

    it("says why a zip couldn't be used, though its job went well", async () => {
      await told("/maps", { status: "failed", error: "Every file needs a password." });
      expect(await findToast("The zip of photos for Trees couldn't be used")).toBeInTheDocument();
      expect(await findToast(/Every file needs a password/)).toBeInTheDocument();
    });

    it.each([
      ["on the import's page", "/layers/l1/photos/i1", "preview", read],
      ["once it was answered", "/maps", "importing", read],
      ["to the others", "/maps", "preview", { ...read, routine: true }],
    ])("says nothing %s", async (_when, path, status, event) => {
      const calls = await told(path, { status, error: null }, event);
      if (event === read) {
        await vi.waitFor(() =>
          expect(calls.some((call) => call.path.endsWith("/attachment-imports"))).toBe(true),
        );
      }
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(screen.queryByText(/ready to check/)).toBeNull();
    });

    it("lists them by the layer's name, but not a zip that was answered", async () => {
      localStorage.setItem(seenKey(ADMIN.id), SEEN);
      const zip = (id: string, layerId: string, more: Partial<Job> = {}) =>
        job({ ...read, createdBy: { id: ADMIN.id, name: ADMIN.name }, id, layerId, ...more });
      stubFetch({
        ...layerOf,
        "GET /api/layers/l2": { body: { layer: { id: "l2", title: "Signs" } } },
        "GET /api/me": { body: { user: ADMIN } },
        "GET /api/jobs": {
          body: {
            jobs: [
              zip("j1", "l1"),
              zip("j2", "l2"),
              zip("j3", "l2", {
                type: "attachment_import",
                createdAt: "2026-12-21T10:05:00Z",
                result: { refused: "The data was replaced." },
              }),
            ],
            total: 3,
          },
        },
      });
      renderBell();
      await userEvent.click(await screen.findByRole("button", { name: "Notifications, 2 unread" }));
      expect(await screen.findByText("The photos for Trees are ready to check")).toBeVisible();
      expect(await screen.findByText("The photo import for Signs failed")).toBeVisible();
      const failed = screen.getByText("The data was replaced.");
      expect(failed).toBeVisible();
      expect(failed.closest("li")?.querySelector("svg")).toHaveClass("text-red-600");
      expect(screen.queryByText("The photos for Signs are ready to check")).toBeNull();
    });
  });

  it("tells of failed schedules once each, and admins of webhooks turned off (D-176, D-177)", async () => {
    localStorage.setItem(seenKey(ADMIN.id), SEEN);
    const failure = (id: string, overrides: object) => ({
      layer: { id, slug: id, title: id },
      endedAt: "2026-12-21T09:00:00Z",
      error: "The address answered 404.",
      failures: 1,
      stopped: false,
      jobId: null,
      ...overrides,
    });
    stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": {
        body: { jobs: [job({ id: "j1", status: "failed", createdBy: null })], total: 1 },
      },
      "GET /api/schedules/failures": {
        body: {
          failures: [
            failure("Roads", { jobId: "j1" }),
            failure("Rivers", { stopped: true, failures: 10 }),
          ],
        },
      },
      "GET /api/webhooks": {
        body: {
          webhooks: [
            { id: "w1", name: "Portal", stopped: true, stoppedAt: "2026-12-21T11:00:00Z" },
            { id: "w2", name: "Fine", stopped: false, stoppedAt: null },
          ],
        },
      },
    });
    renderBell();
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Notifications, 3 unread" }));
    const list = await screen.findByRole("list", { name: "Finished work" });
    expect(
      within(list)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/settings/webhooks/w1", "/layers/Roads", "/layers/Rivers"]);
    expect(within(list).getByText("The webhook Portal was turned off")).toBeInTheDocument();
    expect(within(list).getByText("Scheduled refresh of Roads failed")).toBeInTheDocument();
    expect(within(list).getByText("The schedule of Rivers stopped")).toBeInTheDocument();
  });

  it("tells admins of background work that stands still, as new until read (D-185)", async () => {
    // Marked read after the last round, and before it counted as stalled.
    localStorage.setItem(seenKey(ADMIN.id), "2026-12-21T10:03:00.000Z");
    const { calls } = stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
      "GET /api/background": { body: { lastRoundAt: "2026-12-21T10:00:00.000Z", stalled: true } },
    });
    // As in the panel, where the bell is there twice: they share one request.
    renderAt(
      "/layers",
      <RequireSession>
        <NotificationBell collapsed={false} />
        <NotificationBell collapsed />
      </RequireSession>,
    );
    const [bell] = await screen.findAllByRole("button", { name: "Notifications, 1 unread" });
    expect(calls.filter((call) => call.path === "/api/background")).toHaveLength(1);
    const user = userEvent.setup();
    await user.click(bell as HTMLElement);
    const link = await screen.findByRole("link", { name: /Background work has stopped/ });
    expect(link).toHaveAttribute("href", "/");
    expect(link.querySelector("time")).toHaveAttribute("dateTime", "2026-12-21T10:05:00.000Z");
    await user.click(screen.getByRole("button", { name: "Mark all read" }));
    expect(screen.queryByText("Unread")).toBeNull();
    expect(screen.getByText("Background work has stopped")).toBeInTheDocument();
  });

  const RUNNING = {
    lastRoundAt: null,
    stalled: false,
    workerSeenAt: null,
    workerStalled: false,
  };

  it("tells of a worker that is gone, dated from when that counted (D-239)", () => {
    const at = "2026-12-21T12:00:00.000Z";
    const gone = { ...RUNNING, workerSeenAt: "2026-12-21T10:00:00.000Z", workerStalled: true };
    expect(withStalledBackground([], gone, at)).toEqual([
      expect.objectContaining({
        title: "The worker has stopped",
        at: "2026-12-21T10:05:00.000Z",
        undated: false,
        href: "/",
      }),
    ]);
    expect(withStalledBackground([], { ...gone, workerSeenAt: null }, at)).toEqual([
      expect.objectContaining({ title: "The worker has never started", at, undated: true }),
    ]);
  });

  it("gives background work that never ran no date, and running work no notice (D-185)", async () => {
    const at = "2026-12-21T10:00:00.000Z";
    expect(withStalledBackground([], { ...RUNNING, lastRoundAt: null, stalled: true }, at)).toEqual(
      [expect.objectContaining({ title: "Background work has never started", at, undated: true })],
    );
    expect(withStalledBackground([], RUNNING, at)).toEqual([]);
    expect(withStalledBackground([], undefined, at)).toEqual([]);
  });

  it("asks for what no event tells when it is opened, unless it has just asked (D-276)", async () => {
    const { calls } = stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
      "GET /api/schedules/failures": { body: { failures: [] } },
      "GET /api/webhooks": { body: { webhooks: [] } },
      "GET /api/background": { body: RUNNING },
    });
    renderBell("/layers");
    const bell = await screen.findByRole("button", { name: "Notifications" });
    act(() => FakeEventSource.latest().open());
    const asked = (path: string) => calls.filter((call) => call.path === path).length;
    await vi.waitFor(() => expect(asked("/api/background")).toBe(1));
    const user = userEvent.setup();
    await user.click(bell);
    await user.click(bell);
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(asked("/api/webhooks")).toBe(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
    await user.click(bell);
    await vi.waitFor(() => {
      for (const path of ["/api/schedules/failures", "/api/webhooks", "/api/background"]) {
        expect(asked(path), path).toBe(2);
      }
    });
    vi.restoreAllMocks();
  });

  it("asks again for the list that the server names, and for no other (D-278)", async () => {
    let failures: unknown[] = [];
    const { calls } = stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
      "GET /api/schedules/failures": () => ({ body: { failures } }),
      "GET /api/webhooks": { body: { webhooks: [] } },
      "GET /api/background": { body: RUNNING },
    });
    renderBell("/layers");
    await screen.findByRole("button", { name: "Notifications" });
    act(() => FakeEventSource.latest().open());
    const asked = () =>
      ["/api/schedules/failures", "/api/webhooks", "/api/background"].map(
        (path) => calls.filter((call) => call.path === path).length,
      );
    await vi.waitFor(() => expect(asked()).toEqual([1, 1, 1]));
    failures = [
      {
        layer: { id: "l1", slug: "roads", title: "Roads" },
        endedAt: new Date(Date.now() + 1000).toISOString(),
        error: "The file could not be downloaded.",
        failures: 1,
        stopped: false,
        jobId: null,
      },
    ];
    act(() => FakeEventSource.latest().emit("notice", { of: "schedules" }));
    await screen.findByRole("button", { name: "Notifications, 1 unread" });
    expect(asked()).toEqual([2, 1, 1]);
    act(() => FakeEventSource.latest().emit("notice", { of: "background" }));
    await vi.waitFor(() => expect(asked()).toEqual([2, 1, 2]));
    act(() => FakeEventSource.latest().emit("notice", { of: "something new" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(asked()).toEqual([2, 1, 2]);
  });

  it("does not toast a job whose page is open", async () => {
    stubFetch({
      "GET /api/me": { body: { user: ADMIN } },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
    });
    renderBell("/jobs/mine");
    await screen.findByRole("button", { name: "Notifications" });
    act(() =>
      FakeEventSource.latest().emit(
        "job",
        jobEvent({ id: "mine", status: "failed", createdBy: ADMIN.id }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Loading data failed")).toBeNull();
  });
});
