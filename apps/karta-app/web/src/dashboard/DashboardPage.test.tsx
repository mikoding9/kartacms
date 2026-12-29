import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job, MapSummary, Upload } from "../api/types.ts";
import {
  ADMIN,
  EDITOR,
  makeLayer,
  PUBLISHER,
  renderAt,
  type StubRoutes,
  stubFetch,
  VIEWER,
} from "../test/utils.tsx";
import { checklistSteps } from "./Checklist.tsx";
import { DashboardPage } from "./DashboardPage.tsx";
import { gridFor, tilesFor } from "./StatTiles.tsx";
import type { Stats } from "./types.ts";

const current = vi.hoisted(() => ({ user: null as unknown }));
vi.mock("../auth/RequireSession.tsx", () => ({ useCurrentUser: () => current.user }));

const tour = vi.hoisted(() => ({ start: vi.fn(async () => true) }));
vi.mock("../onboarding/tour.ts", () => ({
  startTour: tour.start,
  useFirstVisitTour: () => {},
}));

const ADMIN_STATS: Stats = {
  layers: 3,
  maps: 1,
  styles: 4,
  users: 2,
  jobs: { running: 1, failed24h: 1 },
  firstSteps: { data: true, style: false, map: true, share: false },
};
/** What a publisher gets: the admin figures are null. */
const PUBLISHER_STATS: Stats = { ...ADMIN_STATS, users: null, jobs: null };
/** What anyone else gets, who has no first steps either. */
const VIEWER_STATS: Stats = { ...PUBLISHER_STATS, firstSteps: null };

const YESTERDAY = new Date(Date.now() - 86_400_000).toISOString();

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "j1",
    type: "vector_ingest",
    status: "failed",
    progress: 0,
    layerId: null,
    uploadId: null,
    result: null,
    error: "The file has no layers.",
    attempts: 1,
    createdAt: YESTERDAY,
    startedAt: null,
    finishedAt: YESTERDAY,
    createdBy: null,
    ...overrides,
  } as Job;
}

function map(overrides: Partial<MapSummary> = {}): MapSummary {
  return {
    id: "m1",
    slug: "parks",
    title: "City parks",
    description: null,
    basemapId: null,
    noBasemap: false,
    visibility: "private",
    activeKeyCount: 0,
    view: null,
    revision: 1,
    owner: null,
    layerCount: 1,
    basemapName: null,
    createdAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-21T10:00:00Z",
    ...overrides,
  } as MapSummary;
}

const upload: Upload = {
  id: "up1",
  filename: "roads.gpkg",
  size: 100,
  contentType: "application/geopackage+sqlite3",
  status: "done",
  error: null,
  createdAt: "2026-12-22T09:00:00Z",
  updatedAt: "2026-12-22T09:00:00Z",
  uploadedBy: null,
  team: null,
};

function adminRoutes(overrides: StubRoutes = {}): StubRoutes {
  return {
    "GET /api/stats": { body: ADMIN_STATS },
    "GET /api/maps": { body: { maps: [map()] } },
    "GET /api/sample": { body: { sample: null } },
    "GET /api/uploads": { body: { uploads: [upload], total: 1 } },
    "GET /api/layers": { body: { layers: [makeLayer({ title: "Roads" })], total: 1 } },
    "GET /api/jobs": ({ url }) =>
      url.includes("status=failed")
        ? { body: { jobs: [job({ subject: "Roads 2026" })], total: 1 } }
        : {
            body: {
              jobs: [job({ id: "j2", status: "running", progress: 0.4, error: null })],
              total: 1,
            },
          },
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  tour.start.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DashboardPage (D-145)", () => {
  it("asks for the five maps changed last, not for all of them (D-226)", async () => {
    current.user = ADMIN;
    const { calls } = stubFetch(adminRoutes());
    renderAt("/", <DashboardPage />);
    const maps = await screen.findByRole("region", { name: "Recent maps" });
    expect(await within(maps).findByRole("link", { name: "City parks" })).toBeInTheDocument();
    const asked = calls.filter((call) => call.path === "/api/maps").map((call) => call.url);
    expect(asked.sort()).toEqual([
      // The offer of sample data: has the person a map of their own?
      "/api/maps?owner=me&limit=1",
      "/api/maps?sort=-updated&limit=5",
    ]);
  });

  it("gives admins figures, failed and running jobs, uploads, layers and maps", async () => {
    current.user = ADMIN;
    stubFetch(adminRoutes());
    renderAt("/", <DashboardPage />);
    expect(await screen.findByText("Welcome back, Ada.")).toBeInTheDocument();
    const figures = await screen.findByRole("list", { name: "Figures" });
    expect(within(figures).getByRole("link", { name: /Failed in 24 h/ })).toHaveAttribute(
      "href",
      "/jobs?status=failed",
    );
    // One number for what is stored: the Storage card has it (D-263), no tile beside it.
    expect(within(figures).queryByText(/Storage/)).toBeNull();

    const attention = screen.getByRole("region", { name: "Needs attention" });
    expect(await within(attention).findByText("The file has no layers.")).toBeInTheDocument();
    const running = screen.getByRole("region", { name: "Running jobs" });
    expect(await within(running).findByRole("progressbar")).toBeInTheDocument();
    // By what it is about, or by its type when that is not known.
    expect(within(attention).getByRole("link", { name: "Roads 2026, Load data" })).toBeVisible();
    expect(within(running).getByRole("link", { name: "Load data" })).toBeVisible();
    const uploads = screen.getByRole("region", { name: "Recent uploads" });
    expect(await within(uploads).findByRole("link", { name: "roads.gpkg" })).toHaveAttribute(
      "href",
      "/files/uploads/up1",
    );
    const layers = screen.getByRole("region", { name: "Recently edited layers" });
    expect(await within(layers).findByRole("link", { name: "Roads" })).toBeInTheDocument();
    const maps = screen.getByRole("region", { name: "Recent maps" });
    expect(await within(maps).findByRole("link", { name: "City parks" })).toHaveAttribute(
      "href",
      "/maps/m1",
    );
    expect(screen.queryByRole("region", { name: "My exports" })).toBeNull();
    // What the installation stores (D-263): for admins only.
    expect(screen.getByRole("region", { name: "Storage" })).toBeInTheDocument();
  });

  it("leaves out failures of over a week ago, and the running jobs when there are none (D-198)", async () => {
    current.user = ADMIN;
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    stubFetch(
      adminRoutes({
        "GET /api/jobs": ({ url }) => ({
          body: {
            jobs: url.includes("status=failed")
              ? [job({ subject: "Old roads", createdAt: old, finishedAt: old })]
              : [],
            total: 1,
          },
        }),
      }),
    );
    renderAt("/", <DashboardPage />);
    expect(await screen.findByText("Nothing failed in the last 7 days.")).toBeInTheDocument();
    expect(screen.queryByText("Old roads")).toBeNull();
    expect(screen.queryByRole("region", { name: "Running jobs" })).toBeNull();
  });

  it("gives other users their figures and exports, without admin cards or the checklist", async () => {
    current.user = EDITOR;
    const { calls } = stubFetch({
      "GET /api/stats": {
        body: VIEWER_STATS,
      },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/exports": {
        body: {
          exports: [
            {
              id: "e1",
              filename: "roads.geojson",
              layer: { id: "l1", slug: "roads", title: "Roads" },
              status: "succeeded",
            },
          ],
          total: 1,
        },
      },
    });
    renderAt("/", <DashboardPage />);
    const exports = await screen.findByRole("region", { name: "My exports" });
    expect(await within(exports).findByText("roads.geojson")).toBeInTheDocument();
    const figures = await screen.findByRole("list", { name: "Figures" });
    expect(within(figures).queryByText("Users")).toBeNull();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Storage" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
    expect(screen.queryByRole("link", { name: /New layer/ })).toBeNull();
    expect(calls.some((c) => c.path === "/api/jobs" || c.path === "/api/uploads")).toBe(false);
  });

  it("gives publishers their jobs, uploads and a checklist of what they can do (D-169)", async () => {
    current.user = PUBLISHER;
    stubFetch(
      adminRoutes({
        "GET /api/stats": {
          body: {
            ...PUBLISHER_STATS,
            firstSteps: { data: true, style: false, map: false, share: false },
          },
        },
        // Someone else's public map ticks nothing.
        "GET /api/maps": {
          body: { maps: [map({ owner: { id: "u9", name: "Ada" }, visibility: "public" })] },
        },
      }),
    );
    renderAt("/", <DashboardPage />);
    const checklist = await screen.findByRole("region", { name: "Getting started" });
    expect(checklist).toHaveTextContent("1 of 4 done. Publish your first map in four steps.");
    expect(checklist).not.toHaveTextContent("PostGIS");
    for (const name of ["Needs attention", "Running jobs", "Recent uploads"]) {
      expect(screen.getByRole("region", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("link", { name: "Upload data" })).toHaveAttribute(
      "href",
      "/layers/new",
    );
  });

  it("asks a publisher in no team to wait for one before uploading", async () => {
    current.user = { ...PUBLISHER, teams: [] };
    stubFetch(adminRoutes());
    renderAt("/", <DashboardPage />);
    expect(await screen.findByText(/Once an admin adds you to one/)).toBeInTheDocument();
    await screen.findByRole("list", { name: "Figures" });
    expect(screen.queryByRole("link", { name: "Upload data" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
  });

  it("tells someone in no team why they see so little (D-165)", async () => {
    current.user = { ...EDITOR, teams: [] };
    stubFetch({
      "GET /api/stats": {
        body: VIEWER_STATS,
      },
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/layers": { body: { layers: [], total: 0 } },
      "GET /api/exports": {
        body: {
          exports: [
            {
              id: "e1",
              filename: "roads.geojson",
              layer: { id: "l1", slug: "roads", title: "Roads" },
              status: "succeeded",
            },
          ],
          total: 1,
        },
      },
    });
    renderAt("/", <DashboardPage />);
    expect(
      await screen.findByText("You're not in a team yet, so you see public layers only."),
    ).toBeInTheDocument();
  });

  it("warns admins when background work stands still, and says what to check (D-185)", async () => {
    current.user = ADMIN;
    const lastRoundAt = "2026-12-22T10:00:00.000Z";
    stubFetch(adminRoutes({ "GET /api/background": { body: { lastRoundAt, stalled: true } } }));
    renderAt("/", <DashboardPage />);
    const title = await screen.findByText("Background work has stopped");
    const warning = title.closest<HTMLElement>('[role="status"]');
    expect(warning).toHaveTextContent(/layers don't reload on their schedules/);
    expect(warning).toHaveTextContent(/KARTA_SERVER_ROLE.*Hatchet/);
    expect(warning?.querySelector("time")).toHaveAttribute("dateTime", lastRoundAt);
  });

  it("says so when background work has never run (D-185)", async () => {
    current.user = ADMIN;
    stubFetch(
      adminRoutes({ "GET /api/background": { body: { lastRoundAt: null, stalled: true } } }),
    );
    renderAt("/", <DashboardPage />);
    expect(await screen.findByText("Background work has never started")).toBeInTheDocument();
    expect(screen.queryByText(/It last ran/)).toBeNull();
  });

  it("warns admins when the worker is gone, and says that jobs wait (D-239)", async () => {
    current.user = ADMIN;
    const workerSeenAt = "2026-12-22T10:00:00.000Z";
    stubFetch(
      adminRoutes({
        "GET /api/background": {
          body: {
            lastRoundAt: new Date().toISOString(),
            stalled: false,
            workerSeenAt,
            workerStalled: true,
          },
        },
      }),
    );
    renderAt("/", <DashboardPage />);
    const title = await screen.findByText("The worker has stopped");
    const warning = title.closest<HTMLElement>('[role="status"]');
    expect(warning).toHaveTextContent(/uploads, map tiles, exports and other jobs stay queued/);
    expect(warning).toHaveTextContent(/karta-worker/);
    expect(warning?.querySelector("time")).toHaveAttribute("dateTime", workerSeenAt);
    expect(screen.queryByText("Background work has stopped")).toBeNull();
  });

  it("shows no warning while background work runs, and asks only for admins (D-185)", async () => {
    current.user = ADMIN;
    const admin = stubFetch(
      adminRoutes({
        "GET /api/background": { body: { lastRoundAt: new Date().toISOString(), stalled: false } },
      }),
    );
    const { unmount } = renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    expect(admin.calls.some((call) => call.path === "/api/background")).toBe(true);
    expect(screen.queryByText(/Background work/)).toBeNull();
    unmount();

    current.user = PUBLISHER;
    const publisher = stubFetch(adminRoutes());
    renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    expect(publisher.calls.some((call) => call.path === "/api/background")).toBe(false);
  });

  it("warns admins before Hatchet's token ends, and says how to renew it (D-223)", async () => {
    const expiresAt = "2027-01-15T10:00:00.000Z";
    const health = (hatchetToken: unknown) => ({
      "GET /api/health": { body: { status: "ok", version: "1", email: false, hatchetToken } },
    });
    current.user = ADMIN;
    stubFetch(adminRoutes(health({ status: "expires_soon", expiresAt })));
    const soon = renderAt("/", <DashboardPage />);
    const title = await screen.findByText("Karta's access to Hatchet ends soon");
    const warning = title.closest<HTMLElement>('[role="status"]');
    expect(warning).toHaveTextContent(/create-token\.sh --force/);
    expect(warning?.querySelector("time")).toHaveAttribute("dateTime", expiresAt);
    soon.unmount();

    stubFetch(adminRoutes(health({ status: "expired", expiresAt })));
    const ended = renderAt("/", <DashboardPage />);
    expect(await screen.findByText("Karta's access to Hatchet has ended")).toBeInTheDocument();
    ended.unmount();

    stubFetch(adminRoutes(health(null)));
    const fine = renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    expect(screen.queryByText(/access to Hatchet/)).toBeNull();
    fine.unmount();

    current.user = PUBLISHER;
    const publisher = stubFetch(adminRoutes(health({ status: "expired", expiresAt })));
    renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    expect(publisher.calls.some((call) => call.path === "/api/health")).toBe(false);
    expect(screen.queryByText(/access to Hatchet/)).toBeNull();
  });

  it("ticks what the person did themselves, not what there is, and hides once dismissed", async () => {
    current.user = ADMIN;
    // Layers, styles and a public map exist, but someone else made them.
    stubFetch(
      adminRoutes({ "GET /api/maps": { body: { maps: [map({ visibility: "public" })] } } }),
    );
    const { unmount } = renderAt("/", <DashboardPage />);
    const checklist = await screen.findByRole("region", { name: "Getting started" });
    expect(checklist).toHaveTextContent("2 of 4 done. Publish your first map in four steps.");
    for (const name of [/Add data.*\(done\)/, /Make a map.*\(done\)/, /Style it.*\(to do\)/]) {
      expect(within(checklist).getByRole("link", { name })).toBeInTheDocument();
    }
    expect(within(checklist).getByRole("link", { name: /Share it.*\(to do\)/ })).toHaveAttribute(
      "href",
      "/maps",
    );
    await userEvent.click(within(checklist).getByRole("button", { name: "Dismiss the checklist" }));
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
    unmount();
    renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
  });

  it("hides the checklist for good when every step is done", async () => {
    current.user = ADMIN;
    const firstSteps = { data: true, style: true, map: true, share: true };
    stubFetch(adminRoutes({ "GET /api/stats": { body: { ...ADMIN_STATS, firstSteps } } }));
    const { unmount } = renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
    unmount();
    // The map was made private again.
    stubFetch(adminRoutes());
    renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
  });

  it.each([
    ["someone who can read layers", EDITOR, 2, "Make one", "/maps"],
    ["an admin without layers", ADMIN, 0, "Add data first", "/layers/new"],
    ["a publisher without layers", PUBLISHER, 0, "Add data first", "/layers/new"],
    ["a publisher in no team, without layers", { ...PUBLISHER, teams: [] }, 0, null, null],
    ["a viewer without layers", VIEWER, 0, null, null],
  ])("says what to do about having no maps: %s", async (_who, user, layers, name, href) => {
    current.user = user;
    stubFetch(
      adminRoutes({
        "GET /api/stats": { body: { ...VIEWER_STATS, layers, maps: 0 } },
        "GET /api/maps": { body: { maps: [] } },
        "GET /api/exports": { body: { exports: [], total: 0 } },
      }),
    );
    renderAt("/", <DashboardPage />);
    const card = await screen.findByRole("region", { name: "Recent maps" });
    await within(card).findByText(name ?? /Ask an admin for access to one/);
    if (name && href) {
      expect(within(card).getByRole("link", { name })).toHaveAttribute("href", href);
    } else {
      expect(card).toHaveTextContent("No maps yet. A map needs a layer.");
      expect(within(card).queryByRole("link", { name: /Make one|Add data/ })).toBeNull();
    }
  });

  it("replays the tour from Take the tour", async () => {
    current.user = ADMIN;
    stubFetch(adminRoutes());
    renderAt("/", <DashboardPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Take the tour" }));
    expect(tour.start).toHaveBeenCalledWith(ADMIN);
  });
});

describe("dashboard helpers", () => {
  it("leaves admin tiles out when the figures are null", () => {
    expect(tilesFor(VIEWER_STATS).map((t) => t.label)).toEqual(["Layers", "Maps", "Styles"]);
    expect(tilesFor(ADMIN_STATS).map((t) => t.label)).toEqual([
      "Layers",
      "Maps",
      "Styles",
      "Users",
      "Running jobs",
      "Failed in 24 h",
    ]);
    expect(tilesFor(ADMIN_STATS).find((t) => t.label === "Failed in 24 h")?.alert).toBe(true);
  });

  it("has the same four steps for admins and publishers", () => {
    const done = { data: false, style: true, map: false, share: true };
    for (const admin of [true, false]) {
      const steps = checklistSteps(done, admin);
      expect(steps.map((s) => s.label)).toEqual(["Add data", "Style it", "Make a map", "Share it"]);
      expect(steps.map((s) => s.done)).toEqual([false, true, false, true]);
    }
  });
});

describe("the tiles' grid", () => {
  it("leaves no empty column beside an admin's six, and keeps the others' as it was", () => {
    // Six: 2, 3 or 6 beside each other, so every row is full.
    expect(gridFor(6)).toBe("grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6");
    expect(gridFor(3)).toBe("grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7");
  });
});
