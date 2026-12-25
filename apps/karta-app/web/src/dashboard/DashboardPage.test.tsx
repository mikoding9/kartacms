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
} from "../test/utils.tsx";
import { checklistSteps } from "./Checklist.tsx";
import { DashboardPage } from "./DashboardPage.tsx";
import { tilesFor } from "./StatTiles.tsx";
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
  storageBytes: 5 * 1024 * 1024,
  jobs: { running: 1, failed24h: 1 },
};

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
    expect(within(figures).getByRole("link", { name: /Storage used/ })).toBeInTheDocument();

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
        body: { layers: 2, maps: 1, styles: 2, users: null, storageBytes: null, jobs: null },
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
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
    expect(screen.queryByRole("link", { name: /New layer/ })).toBeNull();
    expect(calls.some((c) => c.path === "/api/jobs" || c.path === "/api/uploads")).toBe(false);
  });

  it("gives publishers their jobs, uploads and a checklist of what they can do (D-169)", async () => {
    current.user = PUBLISHER;
    stubFetch(
      adminRoutes({
        "GET /api/stats": {
          body: { layers: 2, maps: 1, styles: 2, users: null, storageBytes: null, jobs: null },
        },
        // Someone else's public map: not the publisher's own step.
        "GET /api/maps": {
          body: { maps: [map({ owner: { id: "u9", name: "Ada" }, visibility: "public" })] },
        },
      }),
    );
    renderAt("/", <DashboardPage />);
    const checklist = await screen.findByRole("region", { name: "Getting started" });
    expect(checklist).toHaveTextContent("2 of 4 done. Publish your first map in four steps.");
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
        body: { layers: 2, maps: 1, styles: 2, users: null, storageBytes: null, jobs: null },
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

  it("ticks the checklist from real counts and hides it once dismissed", async () => {
    current.user = ADMIN;
    stubFetch(adminRoutes());
    const { unmount } = renderAt("/", <DashboardPage />);
    const checklist = await screen.findByRole("region", { name: "Getting started" });
    expect(within(checklist).getByText("4 of 5 done.", { exact: false })).toBeInTheDocument();
    expect(within(checklist).getByRole("link", { name: /Share it.*\(to do\)/ })).toHaveAttribute(
      "href",
      "/maps",
    );
    await userEvent.click(within(checklist).getByRole("button", { name: "Dismiss the checklist" }));
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
    unmount();
    renderAt("/", <DashboardPage />);
    await screen.findByRole("region", { name: "Recent maps" });
    await screen.findByRole("list", { name: "Figures" });
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
  });

  it("hides the checklist when every step is done", async () => {
    current.user = ADMIN;
    stubFetch(
      adminRoutes({ "GET /api/maps": { body: { maps: [map({ visibility: "public" })] } } }),
    );
    renderAt("/", <DashboardPage />);
    await screen.findByRole("list", { name: "Figures" });
    await within(screen.getByRole("region", { name: "Recent maps" })).findByText("City parks");
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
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
    expect(
      tilesFor({ layers: 1, maps: 0, styles: 0, users: null, storageBytes: null, jobs: null }).map(
        (t) => t.label,
      ),
    ).toEqual(["Layers", "Maps", "Styles"]);
    expect(tilesFor(ADMIN_STATS).find((t) => t.label === "Failed in 24 h")?.alert).toBe(true);
  });

  it("ticks each step from its count", () => {
    const facts = { uploads: 0, layers: 1, styles: 0, maps: 2, sharedMaps: 0 };
    const steps = checklistSteps(facts, true);
    expect(steps.map((s) => s.done)).toEqual([false, true, false, true, false]);
    // A publisher's upload makes the layer, so there is no step for it.
    expect(checklistSteps(facts, false).map((s) => s.label)).toEqual([
      "Upload data",
      "Style it",
      "Make a map",
      "Share it",
    ]);
  });
});
