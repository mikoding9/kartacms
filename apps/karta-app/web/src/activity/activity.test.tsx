import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job, ShownUpload, UploadDetail } from "../api/types.ts";
import { chooseSystem, systemsList } from "../test/systems.ts";
import { findToast, makeLayer, renderAt, type StubReply, stubFetch } from "../test/utils.tsx";
import { clearToastsForTests } from "../ui/toast.tsx";
import { JobDetailPage } from "./JobDetailPage.tsx";
import { JobsPage } from "./JobsPage.tsx";
import {
  buildResultText,
  cleanupResultText,
  excerpt,
  jobsRefreshInterval,
  jobTypeLabel,
  skippedText,
} from "./shared.tsx";
import { UploadDetailPage, UploadsPage } from "./UploadsPage.tsx";

const user = vi.hoisted(() => ({ canAdminister: true }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: user.canAdminister ? "admin" : "viewer",
    abilities: user.canAdminister ? ["administer", "manage_layers", "edit_features"] : [],
    teams: user.canAdminister ? [] : [{ id: "t-field", name: "Field" }],
  }),
}));

beforeEach(() => {
  user.canAdminister = true;
});
afterEach(() => {
  clearToastsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job1",
    type: "vector_ingest",
    status: "queued",
    progress: 0,
    layerId: null,
    layerIds: [],
    uploadId: "up1",
    result: null,
    error: null,
    attempts: 0,
    createdAt: "2026-12-21T10:00:00Z",
    startedAt: null,
    finishedAt: null,
    createdBy: { id: "u1", name: "Ada" },
    ...overrides,
  };
}

function makeUpload(overrides: Partial<ShownUpload> = {}): ShownUpload {
  return {
    id: "up1",
    filename: "roads.gpkg",
    size: 5 * 1024 * 1024,
    contentType: "application/geopackage+sqlite3",
    status: "done",
    error: null,
    createdAt: "2026-12-21T10:00:00Z",
    updatedAt: "2026-12-21T10:05:00Z",
    uploadedBy: { id: "u1", name: "Ada" },
    team: null,
    canDownload: true,
    inUse: null,
    mine: true,
    layers: [],
    layerCount: 0,
    earlierOf: null,
    ...overrides,
  };
}

describe("jobsRefreshInterval", () => {
  it("polls every 2 s only while a job is queued or running", () => {
    expect(jobsRefreshInterval(undefined)).toBe(0);
    expect(jobsRefreshInterval({ jobs: [makeJob({ status: "running" })] })).toBe(2000);
    expect(jobsRefreshInterval({ jobs: [makeJob({ status: "queued" })] })).toBe(2000);
    expect(
      jobsRefreshInterval({
        jobs: [makeJob({ status: "succeeded" }), makeJob({ status: "failed" })],
      }),
    ).toBe(0);
  });

  it("labels the build and cleanup jobs and words their results", () => {
    expect(jobTypeLabel("vector_tile_build")).toBe("Build map tiles");
    expect(jobTypeLabel("cleanup")).toBe("Clean up files");
    expect(
      buildResultText({ size: 3 * 1024 * 1024, min_zoom: 0, max_zoom: 14, features: 1234 }),
    ).toBe(`Built ${(1234).toLocaleString()} features, 3 MB, zooms 0–14`);
    expect(buildResultText({ size: 2048, min_zoom: 5, max_zoom: 5, features: 1 })).toBe(
      "Built 1 feature, 2 KB, zooms 5",
    );
    expect(buildResultText({ size: 100, min_zoom: 0, max_zoom: 3 })).toBe("Built 100 B, zooms 0–3");
    expect(buildResultText(null)).toBeNull();
    expect(cleanupResultText({ deleted_builds: 2, deleted_orphans: 1, bytes: 5 * 1024 })).toBe(
      "Deleted 2 builds and 1 orphaned file (5 KB)",
    );
    expect(cleanupResultText({ deleted_builds: 1, deleted_orphans: 0, bytes: 0 })).toBe(
      "Deleted 1 build and 0 orphaned files (0 B)",
    );
    expect(
      cleanupResultText({ deleted_builds: 0, deleted_orphans: 0, bytes: 0, dropped_tables: 2 }),
    ).toBe("Deleted 0 builds and 0 orphaned files (0 B), and dropped 2 replaced tables");
    expect(
      cleanupResultText({ deleted_builds: 1, deleted_orphans: 0, bytes: 0, deleted_thumbnails: 3 }),
    ).toBe("Deleted 1 build and 0 orphaned files (0 B), 3 unused thumbnails");
    const assets = { deleted_builds: 0, deleted_orphans: 0, bytes: 2048, asset_errors: 1 };
    expect(cleanupResultText({ ...assets, deleted_asset_files: 1 })).toBe(
      "Deleted 0 builds and 0 orphaned files (2 KB), 1 unused icon, sprite or font file",
    );
    expect(
      cleanupResultText({
        ...assets,
        deleted_asset_files: 256,
        deleted_thumbnails: 1,
        dropped_tables: 1,
      }),
    ).toBe(
      "Deleted 0 builds and 0 orphaned files (2 KB), 1 unused thumbnail, 256 unused icon, sprite or font files, and dropped 1 replaced table",
    );
    expect(cleanupResultText({ ...assets, deleted_asset_files: 0 })).toBe(
      "Deleted 0 builds and 0 orphaned files (2 KB)",
    );
    expect(cleanupResultText({ deleted: 3 })).toBeNull();
  });

  it("words a CSV's skipped rows", () => {
    expect(skippedText(1)).toBe("Skipped 1 row without coordinates");
    expect(skippedText(1234)).toBe("Skipped 1,234 rows without coordinates");
  });

  it("cuts an error to its first line", () => {
    expect(excerpt("Line one\nstack", 80)).toBe("Line one");
    expect(excerpt("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
  });
});

describe("JobsPage", () => {
  it("lists jobs with labels, status, progress and error excerpts", async () => {
    stubFetch({
      "GET /api/jobs": {
        body: {
          jobs: [
            makeJob({ id: "a", status: "running", progress: 0.4, subject: "City parks" }),
            makeJob({
              id: "b",
              type: "drop_uploaded_table",
              status: "failed",
              error: "The table could not be dropped.\nmore detail",
            }),
            makeJob({ id: "c", type: "noop", status: "succeeded" }),
          ],
        },
      },
    });
    renderAt("/jobs", <JobsPage />);
    const table = await screen.findByRole("table", { name: "Jobs" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(within(rows[0] as HTMLElement).getByRole("link", { name: "Load data" })).toHaveAttribute(
      "href",
      "/jobs/a",
    );
    expect(within(rows[0] as HTMLElement).getByText("City parks")).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByText("Running")).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "40",
    );
    expect(within(rows[1] as HTMLElement).getByText("Delete uploaded data")).toBeInTheDocument();
    expect(
      within(rows[1] as HTMLElement).getByText("The table could not be dropped."),
    ).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).getByText("Test job")).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("polls while a job runs and stops once none is active", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let replies = 0;
    const { calls } = stubFetch({
      "GET /api/jobs": () => {
        replies += 1;
        return {
          body: {
            jobs: [
              replies === 1
                ? makeJob({ status: "running", progress: 0.5 })
                : makeJob({ status: "succeeded", progress: 1 }),
            ],
          },
        };
      },
    });
    renderAt("/jobs", <JobsPage />);
    expect(await screen.findByText("Running")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(2100));
    expect(await screen.findByText("Succeeded")).toBeInTheDocument();
    const count = calls.filter((c) => c.path === "/api/jobs").length;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(calls.filter((c) => c.path === "/api/jobs").length).toBe(count);
  });

  it("hides maintenance jobs unless asked for", async () => {
    const { calls } = stubFetch({
      "GET /api/jobs": ({ url }) => ({
        body: {
          jobs: url.includes("maintenance=true")
            ? [
                makeJob({ id: "p", type: "tile_cache_purge", status: "succeeded", uploadId: null }),
                makeJob({ id: "c", type: "cleanup", status: "succeeded", uploadId: null }),
              ]
            : [makeJob({ status: "succeeded" })],
        },
      }),
    });
    renderAt("/jobs", <JobsPage />);
    const checkbox = screen.getByRole("checkbox", { name: "Show maintenance jobs" });
    expect(checkbox).not.toBeChecked();
    expect(await screen.findByRole("link", { name: "Load data" })).toBeInTheDocument();
    expect(calls.at(-1)?.url).toBe("/api/jobs?limit=50&offset=0&sort=-created");
    await userEvent.click(checkbox);
    expect(await screen.findByRole("link", { name: "Clear cached tiles" })).toHaveAttribute(
      "href",
      "/jobs/p",
    );
    expect(screen.getByRole("link", { name: "Clean up files" })).toHaveAttribute("href", "/jobs/c");
    expect(calls.at(-1)?.url).toBe("/api/jobs?limit=50&offset=0&sort=-created&maintenance=true");
  });

  it("pages, sorts, searches and filters on the server, with the view in the URL (D-143)", async () => {
    const { calls } = stubFetch({
      "GET /api/jobs": () => ({
        body: {
          jobs: Array.from({ length: 50 }, (_, at) =>
            makeJob({ id: `j${at}`, status: "succeeded" }),
          ),
          total: 120,
        },
      }),
    });
    const { location } = renderAt("/jobs", <JobsPage />);
    const pages = await screen.findByRole("navigation", { name: "Pages" });
    expect(within(pages).getByText("1–50 of 120")).toBeInTheDocument();
    expect(within(pages).getByText("Page 1 of 3")).toBeInTheDocument();
    expect(within(pages).getByRole("button", { name: "Previous page" })).toBeDisabled();

    await userEvent.click(within(pages).getByRole("button", { name: "Next page" }));
    expect(await within(pages).findByText("51–100 of 120")).toBeInTheDocument();
    expect(calls.at(-1)?.url).toBe("/api/jobs?limit=50&offset=50&sort=-created");
    expect(location.history.at(-1)).toBe("/jobs?page=2");

    const created = screen.getByRole("columnheader", { name: /Created/ });
    expect(created).toHaveAttribute("aria-sort", "descending");
    await userEvent.click(within(created).getByRole("button"));
    expect(created).toHaveAttribute("aria-sort", "ascending");
    // A new sort goes back to the first page.
    expect(calls.at(-1)?.url).toBe("/api/jobs?limit=50&offset=0&sort=created");

    await userEvent.type(screen.getByRole("searchbox", { name: "Search jobs" }), "ingest");
    await vi.waitFor(() =>
      expect(calls.at(-1)?.url).toBe("/api/jobs?limit=50&offset=0&sort=created&q=ingest"),
    );
    expect(location.history.at(-1)).toBe("/jobs?sort=created&q=ingest");
  });

  it("reads the view from the URL", async () => {
    const { calls } = stubFetch({
      "GET /api/jobs": { body: { jobs: [makeJob({ status: "failed" })], total: 1 } },
    });
    renderAt("/jobs?status=failed&sort=type&size=25&page=1", <JobsPage />);
    expect(await screen.findByRole("link", { name: "Load data" })).toBeInTheDocument();
    expect(calls.at(-1)?.url).toBe("/api/jobs?limit=25&offset=0&sort=type&status=failed");
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveTextContent("Failed");
  });

  it("says nothing matches, and clears the filters", async () => {
    stubFetch({
      "GET /api/jobs": ({ url }) => ({
        body: url.includes("status=")
          ? { jobs: [], total: 0 }
          : { jobs: [makeJob({ status: "succeeded" })], total: 1 },
      }),
    });
    renderAt("/jobs?status=cancelled", <JobsPage />);
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByRole("link", { name: "Load data" })).toBeInTheDocument();
  });

  it("says when there are no jobs", async () => {
    stubFetch({ "GET /api/jobs": { body: { jobs: [] } } });
    renderAt("/jobs", <JobsPage />);
    expect(await screen.findByText("No jobs yet")).toBeInTheDocument();
  });
});

describe("JobDetailPage", () => {
  const layerA = makeLayer({ id: "la", title: "Roads", sourceType: "upload", uploadId: "up1" });

  it.each([
    ["running", [], null],
    ["succeeded", [{ id: "la", slug: "roads", title: "Roads" }], "/maps/m1?add=la"],
    ["failed", [], "/maps/m1"],
  ] as const)(
    "leads back to the map it was started from, when %s (D-267)",
    async (status, layers, href) => {
      stubFetch({
        "GET /api/jobs/job1": { body: { job: makeJob({ status }), layers } },
        "GET /api/uploads/up1": { body: { upload: makeUpload(), jobs: [], layers: [] } },
      });
      renderAt("/jobs/job1?map=m1", <JobDetailPage id="job1" />);
      await screen.findByRole("heading", { name: "Load data" });
      const back = screen.queryByRole("link", { name: "Back to your map" });
      if (href) expect(back).toHaveAttribute("href", href);
      else expect(back).toBeNull();
    },
  );

  it("shows a finished ingest with its upload and layers", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            status: "succeeded",
            progress: 1,
            attempts: 1,
            layerId: "la",
            layerIds: ["la", "lb"],
            result: { tables: ["roads_ab12", "rails_cd34"] },
            startedAt: "2026-12-21T10:01:00Z",
            finishedAt: "2026-12-21T10:02:00Z",
          }),
          layers: [{ id: "la", slug: "roads", title: "Roads" }],
        },
      },
      "GET /api/uploads/up1": {
        body: { upload: makeUpload(), jobs: [], layers: [layerA] },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByRole("heading", { name: "Load data" })).toBeInTheDocument();
    const result = screen.getByRole("region", { name: "Result" });
    expect(await within(result).findByRole("link", { name: "roads.gpkg" })).toHaveAttribute(
      "href",
      "/files/uploads/up1",
    );
    expect(within(result).getByRole("link", { name: "Roads" })).toHaveAttribute(
      "href",
      "/layers/la",
    );
    // The second one was deleted since.
    expect(within(result).getByText("A layer that is gone, or that you can't see")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel job" })).not.toBeInTheDocument();
    expect(within(result).queryByText(/without coordinates/)).not.toBeInTheDocument();
    expect(within(result).queryByText(/Windows-1252/)).not.toBeInTheDocument();
  });

  describe("with styles from QGIS (D-282)", () => {
    const openJob = async (result: Job["result"], overrides: Partial<Job> = {}) => {
      const job = makeJob({ status: "succeeded", uploadId: null, layerId: "la", ...overrides });
      const layers = ["Parks", "Roads", "Trees", "Soil"].map((title) => ({
        id: title.toLowerCase(),
        slug: title.toLowerCase(),
        title,
      }));
      stubFetch({ "GET /api/jobs/job1": { body: { job: { ...job, result }, layers } } });
      renderAt("/jobs/job1", <JobDetailPage id="job1" />);
      await screen.findByRole("region", { name: "Result" });
    };
    const style = (layer_id: string, copied: boolean, ...notes: string[]) => ({
      layer_id,
      title: "As it was in the file",
      copied,
      notes,
    });

    it("says what was copied, in one line where nothing is missing", async () => {
      await openJob({
        styles: [
          style("parks", true),
          style("trees", true, "labels", "units"),
          style("roads", true),
          style("soil", false, "rules"),
          style("gone", false, "rules"),
        ],
      });
      const part = await screen.findByRole("region", { name: "Styles from QGIS" });
      expect(within(part).getByText(/^Copied: /)).toHaveTextContent("Copied: Parks, Roads");
      const rows = within(part).getAllByRole("listitem");
      expect(rows.map((row) => row.textContent)).toEqual([
        "TreesCopied. Left out or changed: labels, sizes in map units.",
        "SoilNot copied: Karta's own style is used. Couldn't be copied: rule-based symbols.",
      ]);
      expect(within(part).getByRole("link", { name: "Soil" })).toHaveAttribute(
        "href",
        "/layers/soil",
      );
      expect(within(part).queryByText(/As it was in the file/)).not.toBeInTheDocument();
    });

    it("says when a layer is seen at some zooms only", async () => {
      await openJob({
        styles: [style("parks", true, "zooms"), style("trees", true, "labels", "zooms")],
      });
      const part = await screen.findByRole("region", { name: "Styles from QGIS" });
      const rows = within(part).getAllByRole("listitem");
      const seen = "Seen only when you zoom in or out far enough, as in QGIS.";
      expect(rows.map((row) => row.textContent)).toEqual([
        `ParksCopied. ${seen}`,
        `TreesCopied. Left out or changed: labels. ${seen}`,
      ]);
    });

    it("says something else, once, for notes it doesn't know", async () => {
      await openJob({
        styles: [style("parks", true, "new_one", "toString"), style("soil", false)],
      });
      const part = await screen.findByRole("region", { name: "Styles from QGIS" });
      const rows = within(part).getAllByRole("listitem");
      expect(rows.map((row) => row.textContent)).toEqual([
        "ParksCopied. Left out or changed: something else.",
        "SoilNot copied: Karta's own style is used.",
      ]);
    });

    it("says nothing for a file without styles", async () => {
      await openJob({ tables: ["roads_ab12"] });
      expect(screen.queryByText("Styles from QGIS")).not.toBeInTheDocument();
    });
  });

  it("names a job's layers by the titles in its answer, whatever the job and its file say", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            status: "succeeded",
            layerId: "5539a24c-0000-4000-8000-000000000001",
            layerIds: [
              "5539a24c-0000-4000-8000-000000000001",
              "77777777-0000-4000-8000-000000000002",
            ],
          }),
          layers: [
            { id: "5539a24c-0000-4000-8000-000000000001", slug: "quakes", title: "Earthquakes" },
          ],
        },
      },
      // The file's data went to another layer since: it names none of these.
      "GET /api/uploads/up1": { body: { upload: makeUpload(), jobs: [], layers: [] } },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    const result = await screen.findByRole("region", { name: "Result" });
    expect(within(result).getByRole("link", { name: "Earthquakes" })).toHaveAttribute(
      "href",
      "/layers/5539a24c-0000-4000-8000-000000000001",
    );
    // One that is gone, or that the person can't read: no piece of its id.
    expect(within(result).getByText("A layer that is gone, or that you can't see")).toBeVisible();
    expect(within(result).queryByText(/5539a24c|77777777/)).not.toBeInTheDocument();
  });

  it("names the layer of a job that has no file", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({ type: "export", status: "failed", uploadId: null, layerId: "la" }),
          layers: [{ id: "la", slug: "roads", title: "Roads" }],
        },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByRole("link", { name: "Roads" })).toHaveAttribute(
      "href",
      "/layers/la",
    );
  });

  it("says how many rows of a CSV were skipped", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            status: "succeeded",
            progress: 1,
            layerIds: ["la"],
            result: { tables: ["places_ab12"], skipped_features: 3, read_as: "windows-1252" },
            finishedAt: "2026-12-21T10:02:00Z",
          }),
          layers: [],
        },
      },
      "GET /api/uploads/up1": {
        body: {
          upload: makeUpload({ filename: "places.csv", contentType: "text/csv" }),
          jobs: [],
          layers: [layerA],
        },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    const result = await screen.findByRole("region", { name: "Result" });
    expect(within(result).getByText("Skipped 3 rows without coordinates")).toBeInTheDocument();
    // And that its encoding was a guess.
    expect(
      within(result).getByText(
        "Read as Windows-1252, because the file is not UTF-8. If letters look wrong, save it as UTF-8 and upload again.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the full error and retries a failed job", async () => {
    const failed = makeJob({
      status: "failed",
      attempts: 1,
      error: "The file has no CRS.\nAdd a .prj file to the zip.",
    });
    let job = failed;
    const { calls } = stubFetch({
      "GET /api/jobs/job1": () => ({ body: { job, layers: [] } }),
      "GET /api/jobs": { body: { jobs: [] } },
      "GET /api/uploads/up1": {
        body: { upload: makeUpload({ status: "failed" }), jobs: [], layers: [] },
      },
      "POST /api/jobs/job1/retry": () => {
        job = makeJob({ status: "queued" });
        return { body: { job, layers: [] } };
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByText(/Add a \.prj file to the zip\./)).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Coordinate system" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findAllByText("Queued")).not.toHaveLength(0);
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/jobs/job1/retry")).toBe(true);
    expect(screen.getByRole("button", { name: "Cancel job" })).toBeInTheDocument();
  });

  describe("a load that needs a coordinate system (D-281)", () => {
    const ERROR = "This file doesn't say which coordinate system it uses.";
    const failed = makeJob({
      status: "failed",
      error: ERROR,
      result: { problem: "coordinate_system" },
    });
    function setup() {
      let job = failed;
      const retry = vi.fn((): StubReply => {
        job = makeJob({ status: "queued" });
        return { body: { job, layers: [] } };
      });
      const upload = () =>
        makeUpload({ status: job === failed ? "failed" : "uploaded", error: job.error });
      const stub = stubFetch({
        "GET /api/jobs/job1": () => ({ body: { job, layers: [] } }),
        "GET /api/uploads/up1": () => ({ body: { upload: upload(), jobs: [job], layers: [] } }),
        "GET /api/coordinate-systems": systemsList,
        "POST /api/jobs/job1/retry": retry,
      });
      return { ...stub, retry };
    }

    it.each([
      ["the job's page", "/jobs/job1", <JobDetailPage key="j" id="job1" />],
      ["the upload's page", "/files/uploads/up1", <UploadDetailPage key="u" id="up1" />],
    ])("loads it again with the chosen one, on %s", async (_, path, page) => {
      const { calls } = setup();
      renderAt(path, page);
      const load = await screen.findByRole("button", { name: "Load with this system" });
      expect(load).toBeDisabled();
      // As it was, it would only fail again.
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      await chooseSystem(userEvent.setup(), null, "32748");
      await userEvent.click(load);
      await vi.waitFor(() => expect(screen.queryByText(ERROR)).toBeNull());
      expect(screen.getAllByText("Queued")).not.toHaveLength(0);
      expect(load).not.toBeInTheDocument();
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({ sourceSrid: 32748 });
    });

    it("keeps the choice when the server refuses it", async () => {
      const { retry } = setup();
      retry.mockReturnValueOnce({
        status: 422,
        body: { error: "srid_not_found", message: "PostGIS does not know it." },
      });
      retry.mockReturnValueOnce({
        status: 409,
        body: { error: "job_not_retryable", message: "This job can no longer be retried." },
      });
      renderAt("/jobs/job1", <JobDetailPage id="job1" />);
      await chooseSystem(userEvent.setup(), null, "32748");
      const load = screen.getByRole("button", { name: "Load with this system" });
      await userEvent.click(load);
      expect(await screen.findByText("PostGIS does not know it.")).toBeInTheDocument();
      const field = screen.getByRole("combobox", { name: "Coordinate system" });
      expect(field).toHaveValue("WGS 84 / UTM zone 48S");
      await userEvent.click(load);
      expect(await screen.findByText("This job can no longer be retried.")).toBeInTheDocument();
    });
  });

  it("cancels a running job after confirmation", async () => {
    let job = makeJob({ status: "running", progress: 0.25, attempts: 1 });
    const { calls } = stubFetch({
      "GET /api/jobs/job1": () => ({ body: { job, layers: [] } }),
      "GET /api/jobs": { body: { jobs: [] } },
      "GET /api/uploads/up1": {
        body: { upload: makeUpload({ status: "processing" }), jobs: [], layers: [] },
      },
      "POST /api/jobs/job1/cancel": () => {
        job = makeJob({ status: "cancelled", finishedAt: "2026-12-21T10:03:00Z" });
        return { body: { job, layers: [] } };
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    const status = await screen.findByRole("region", { name: "Status" });
    expect(within(status).getByRole("progressbar", { name: "Job progress" })).toHaveAttribute(
      "aria-valuenow",
      "25",
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel job" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel job" }));
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/jobs/job1/cancel")).toBe(true);
  });

  it.each(["attachment_import_read", "attachment_import"] as const)(
    "ends a photo import for good: no Retry, and none promised (%s)",
    async (type) => {
      let job = makeJob({ type, status: "running", uploadId: null });
      stubFetch({
        "GET /api/jobs/job1": () => ({ body: { job, layers: [] } }),
        "GET /api/jobs": { body: { jobs: [] } },
        "POST /api/jobs/job1/cancel": () => {
          job = { ...job, status: "cancelled" };
          return { body: { job, layers: [] } };
        },
      });
      renderAt("/jobs/job1", <JobDetailPage id="job1" />);
      await userEvent.click(await screen.findByRole("button", { name: "Cancel job" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).not.toHaveTextContent(/retry/i);
      await userEvent.click(within(dialog).getByRole("button", { name: "Cancel job" }));
      expect(await screen.findAllByText("Cancelled")).not.toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    },
  );

  it("shows why an action was refused", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: { job: makeJob({ status: "failed", uploadId: null }), layers: [] },
      },
      "POST /api/jobs/job1/retry": {
        status: 409,
        body: { error: "job_not_retryable", message: "This job can no longer be retried." },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This job can no longer be retried.",
    );
  });

  it("shows a tile-cache purge with its layer and counts", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            type: "tile_cache_purge",
            status: "succeeded",
            uploadId: null,
            layerId: "la",
            layerIds: [],
            result: { deleted: 1, layers: 1 },
          }),
          layers: [{ id: "la", slug: "roads", title: "Roads" }],
        },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByRole("heading", { name: "Clear cached tiles" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Roads" })).toHaveAttribute(
      "href",
      "/layers/la",
    );
    expect(screen.getByText("Deleted 1 tile")).toBeInTheDocument();
  });

  it("shows a scheduled sweep's counts", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            type: "tile_cache_purge",
            status: "succeeded",
            uploadId: null,
            result: { deleted: 1200, layers: 3 },
          }),
          layers: [],
        },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByText("All layers (scheduled sweep)")).toBeInTheDocument();
    expect(
      screen.getByText(`Deleted ${(1200).toLocaleString()} tiles from 3 layers`),
    ).toBeInTheDocument();
  });

  it("shows a vector tile build with its layer and result", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            type: "vector_tile_build",
            status: "succeeded",
            uploadId: null,
            layerId: "la",
            layerIds: [],
            result: {
              build_id: "b1",
              size: 3 * 1024 * 1024,
              min_zoom: 0,
              max_zoom: 14,
              features: 1234,
            },
          }),
          layers: [{ id: "la", slug: "roads", title: "Roads" }],
        },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByRole("heading", { name: "Build map tiles" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Roads" })).toHaveAttribute(
      "href",
      "/layers/la",
    );
    expect(
      screen.getByText(`Built ${(1234).toLocaleString()} features, 3 MB, zooms 0–14`),
    ).toBeInTheDocument();
  });

  it("shows a failed build's error and its layer, without a result", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            type: "vector_tile_build",
            status: "failed",
            uploadId: null,
            layerId: "la",
            layerIds: [],
            error: "The worker cannot read public.roads.",
          }),
          layers: [{ id: "la", slug: "roads", title: "Roads" }],
        },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByText("The worker cannot read public.roads.")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Roads" })).toBeInTheDocument();
    expect(screen.queryByText(/^Built/)).not.toBeInTheDocument();
  });

  it("shows a cleanup's counts", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: makeJob({
            type: "cleanup",
            status: "succeeded",
            uploadId: null,
            result: { deleted_builds: 2, deleted_orphans: 1, bytes: 3 * 1024 * 1024 },
          }),
          layers: [],
        },
      },
    });
    renderAt("/jobs/job1", <JobDetailPage id="job1" />);
    expect(await screen.findByRole("heading", { name: "Clean up files" })).toBeInTheDocument();
    expect(screen.getByText("Deleted 2 builds and 1 orphaned file (3 MB)")).toBeInTheDocument();
  });

  it("shows a not-found message", async () => {
    stubFetch({
      "GET /api/jobs/nope": { status: 404, body: { error: "job_not_found", message: "No job." } },
    });
    renderAt("/jobs/nope", <JobDetailPage id="nope" />);
    expect(await screen.findByText("Job not found")).toBeInTheDocument();
  });
});

describe("UploadsPage", () => {
  it("lists uploads with a readable size and status", async () => {
    stubFetch({
      "GET /api/uploads": {
        body: {
          uploads: [
            makeUpload(),
            makeUpload({ id: "up2", filename: "parks.zip", size: 2048, status: "failed" }),
          ],
        },
      },
    });
    renderAt("/files/uploads", <UploadsPage />);
    const table = await screen.findByRole("table", { name: "Uploads" });
    expect(within(table).getByRole("link", { name: "roads.gpkg" })).toHaveAttribute(
      "href",
      "/files/uploads/up1",
    );
    expect(within(table).getByText("5 MB")).toBeInTheDocument();
    expect(within(table).getByText("2 KB")).toBeInTheDocument();
    expect(within(table).getByText("Loaded")).toBeInTheDocument();
    expect(within(table).getByText("Failed")).toBeInTheDocument();
  });

  const ROADS = { id: "l1", slug: "roads", title: "Roads" };
  const cells = (table: HTMLElement, name: string) =>
    within(within(table).getByRole("link", { name }).closest("tr") as HTMLElement)
      .getAllByRole("cell")
      .map((cell) => cell.textContent);

  it("says what uses each file, and lists the files that no layer uses (D-258)", async () => {
    const all = [
      makeUpload({ inUse: "layer", layers: [ROADS], layerCount: 1 }),
      makeUpload({ id: "up2", filename: "old.gpkg", size: 2048 }),
      makeUpload({ id: "up3", filename: "new.zip", status: "pending", inUse: "job" }),
      makeUpload({ id: "up4", filename: "bad.csv", size: 1024, status: "failed" }),
    ];
    const { calls } = stubFetch({
      "GET /api/uploads": ({ url }) => {
        const unused = new URL(url, "http://localhost").searchParams.get("unused") === "true";
        const uploads = unused ? all.filter((u) => u.id === "up2" || u.id === "up4") : all;
        const totalSize = unused ? 3072 : 0;
        return { body: { uploads, total: uploads.length, totalSize, ownSize: totalSize } };
      },
      "GET /api/me/storage": {
        body: { used: 6 * 1024 * 1024, unused: 3072, limit: null, unusedDays: null },
      },
    });
    const { location } = renderAt("/files/uploads", <UploadsPage />);
    const table = await screen.findByRole("table", { name: "Uploads" });
    expect(cells(table, "roads.gpkg")).toContain("Roads");
    expect(cells(table, "roads.gpkg")).toContain("Ada");
    expect(cells(table, "old.gpkg")).toContain("Nothing");
    expect(cells(table, "bad.csv")).toContain("Nothing");
    // Still being sent: there is no file to speak of yet.
    expect(cells(table, "new.zip")).toContain("—");

    expect(
      await screen.findByText("Files that no layer uses hold 3 KB of what you store."),
    ).toBeInTheDocument();
    // Nothing says that files expire where they don't.
    expect(screen.queryByText(/are deleted after/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show these files" }));
    await waitFor(() => expect(screen.queryByText("roads.gpkg")).toBeNull());
    expect(location.history.at(-1)).toBe("/files/uploads?unused=true");
    expect(calls.at(-1)?.url).toContain("unused=true");
    // All the person's own, and the figure was just said: not twice.
    expect(
      screen.getByText("2 files that no layer uses are listed. Deleting them makes room."),
    ).toBeInTheDocument();
    // The button is gone: the focus is on the filter it set.
    expect(screen.queryByRole("button", { name: "Show these files" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Used by" })).toHaveFocus();
  });

  it("names the layers that use a file, and an earlier file of a layer (D-258)", async () => {
    const paths = { id: "l2", slug: "paths", title: "Paths" };
    stubFetch({
      "GET /api/uploads": {
        body: {
          uploads: [
            makeUpload({ inUse: "layer", layers: [ROADS, paths], layerCount: 5 }),
            // Layers of another team: counted, not named.
            makeUpload({ id: "up2", filename: "theirs.gpkg", inUse: "layer", layerCount: 2 }),
            makeUpload({ id: "up3", filename: "busy.gpkg", inUse: "job" }),
            makeUpload({
              id: "up4",
              filename: "before.gpkg",
              earlierOf: { layer: ROADS, deletedAfter: null },
              uploadedBy: { id: "u2", name: null },
            }),
            makeUpload({
              id: "up5",
              filename: "older.gpkg",
              earlierOf: { layer: null, deletedAfter: "2099-12-30T10:00:00Z" },
            }),
            makeUpload({
              id: "up6",
              filename: "due.gpkg",
              earlierOf: { layer: ROADS, deletedAfter: "2020-01-01T10:00:00Z" },
              uploadedBy: null,
            }),
          ],
          total: 6,
        },
      },
    });
    renderAt("/files/uploads", <UploadsPage />);
    const table = await screen.findByRole("table", { name: "Uploads" });
    expect(cells(table, "roads.gpkg")).toContain("Roads, Paths +3 more");
    // One line, with the whole of it as its title; links in a sentence are underlined.
    expect(within(table).getByTitle("Roads, Paths +3 more")).toHaveClass("truncate");
    for (const link of within(table).getAllByRole("link", { name: "Roads" })) {
      expect(link).toHaveClass("underline");
    }
    expect(
      within(table)
        .getAllByRole("link", { name: "Roads" })
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/layers/l1", "/layers/l1", "/layers/l1"]);
    expect(cells(table, "theirs.gpkg")).toContain("2 layers");
    expect(cells(table, "busy.gpkg")).toContain("A job");
    expect(cells(table, "before.gpkg")).toContain("Earlier file of Roads");
    // A member is not told a colleague's name.
    expect(cells(table, "before.gpkg")).toContain("Someone else");
    expect(cells(table, "older.gpkg").join(" ")).toMatch(
      /Earlier file of a layerDeleted after \D*30\D/,
    );
    // Past its time and still there; and nobody is known to have uploaded it.
    expect(cells(table, "due.gpkg")).toContain("Earlier file of RoadsDeleted at the next clean-up");
    expect(cells(table, "due.gpkg")).toContain("—");

    // It can still be deleted by hand; the question says what it is.
    await userEvent.click(screen.getByRole("button", { name: "Delete before.gpkg" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "This is an earlier file of Roads, whose data was replaced since. Karta keeps the file before the present one so that the earlier data can be loaded again. The layer itself is not changed.",
    );
    expect(dialog).not.toHaveTextContent("You did not upload");
  });

  it("says whose room the listed files take, and when they are deleted", async () => {
    let page = { total: 3, totalSize: 30 * 1024, ownSize: 20 * 1024 };
    stubFetch({
      "GET /api/uploads": () => ({
        body: { uploads: [makeUpload({ mine: false, size: 1024 })], ...page },
      }),
      "GET /api/me/storage": {
        body: { used: 6 * 1024 * 1024, unused: 29 * 1024, limit: 10 * 1024 * 1024, unusedDays: 30 },
      },
    });
    const first = renderAt("/files/uploads?unused=true", <UploadsPage />);
    expect(
      await screen.findByText(
        "3 files that no layer uses are listed, 30 KB in all; 20 KB of it counts for you. Deleting the others makes room for the people who uploaded them.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Files that no layer uses are deleted after 30 days."),
    ).toBeInTheDocument();
    // One file of a colleague: the question says so.
    await userEvent.click(await screen.findByRole("button", { name: "Delete roads.gpkg" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "You did not upload this file: deleting it makes room for the person who did, not for you.",
    );
    first.unmount();

    // All that the person holds in such files is listed: the line above said the figure.
    page = { total: 3, totalSize: 30 * 1024, ownSize: 29 * 1024 };
    const second = renderAt("/files/uploads?unused=true", <UploadsPage />);
    expect(
      await screen.findByText(
        "3 files that no layer uses are listed, 30 KB in all. Part of it counts for the people who uploaded those files, not for you.",
      ),
    ).toBeInTheDocument();
    second.unmount();

    page = { total: 1, totalSize: 1024, ownSize: 0 };
    renderAt("/files/uploads?unused=true", <UploadsPage />);
    expect(
      await screen.findByText(
        "1 file that no layer uses is listed, 1 KB. None of it counts for you: deleting it makes room for the person who uploaded it.",
      ),
    ).toBeInTheDocument();
  });

  it("says that no file is unused, not that nothing matches", async () => {
    stubFetch({
      "GET /api/uploads": { body: { uploads: [], total: 0, totalSize: 0, ownSize: 0 } },
      "GET /api/me/storage": { body: { used: 5, unused: 0, limit: null, unusedDays: 1 } },
    });
    renderAt("/files/uploads?unused=true", <UploadsPage />);
    expect(await screen.findByText("No file is unused")).toBeInTheDocument();
    expect(screen.queryByText("No matches")).toBeNull();
    expect(
      screen.getByText("Files that no layer uses are deleted after 1 day."),
    ).toBeInTheDocument();
  });

  it("says how much of a limit is used, and what of it no layer uses", async () => {
    stubFetch({
      "GET /api/uploads": { body: { uploads: [makeUpload()], total: 1, totalSize: 5 * 1024 ** 2 } },
      "GET /api/me/storage": {
        body: { used: 6 * 1024 * 1024, unused: 0, limit: 10 * 1024 * 1024 },
      },
    });
    renderAt("/files/uploads", <UploadsPage />);
    expect(await screen.findByText("You use 6 MB of 10 MB.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show these files" })).toBeNull();
  });

  it("names the size in the question before one file is deleted", async () => {
    stubFetch({
      "GET /api/uploads": { body: { uploads: [makeUpload()], total: 1 } },
      "GET /api/me/storage": {
        body: { used: 6 * 1024 * 1024, unused: 5 * 1024 * 1024, limit: 10 * 1024 * 1024 },
      },
    });
    renderAt("/files/uploads", <UploadsPage />);
    expect(
      await screen.findByText("You use 6 MB of 10 MB; 5 MB of it is files that no layer uses."),
    ).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Delete roads.gpkg" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "The stored file (5 MB) and its record are deleted.",
    );
  });

  it("offers Download and Delete in each row, or Abort while it is sent (D-198)", async () => {
    let uploads = [
      makeUpload(),
      makeUpload({ id: "up2", filename: "parks.zip", inUse: "layer", canDownload: false }),
      makeUpload({ id: "up3", filename: "new.zip", status: "pending", canDownload: false }),
    ];
    const { calls } = stubFetch({
      "GET /api/uploads": () => ({ body: { uploads, total: uploads.length } }),
      "DELETE /api/uploads/up1": () => {
        uploads = uploads.slice(1);
        return { status: 204 };
      },
      "POST /api/uploads/up3/abort": { body: {} },
    });
    const { location } = renderAt("/files/uploads", <UploadsPage />);
    expect(await screen.findByRole("link", { name: "Download roads.gpkg" })).toHaveAttribute(
      "href",
      "/api/uploads/up1/download",
    );
    expect(screen.queryByRole("link", { name: "Download parks.zip" })).toBeNull();
    const used = screen.getByRole("button", { name: "Delete parks.zip" });
    expect(used).toHaveAttribute("aria-disabled", "true");
    expect(used).toHaveAccessibleDescription("A layer uses this file.");
    expect(screen.queryByRole("button", { name: "Delete new.zip" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Delete roads.gpkg" }));
    let dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete upload" }));
    await waitFor(() => expect(screen.queryByText("roads.gpkg")).toBeNull());
    expect(location.history).toEqual(["/files/uploads"]);

    await userEvent.click(screen.getByRole("button", { name: "Abort new.zip" }));
    dialog = await screen.findByRole("alertdialog");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Abort upload" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
  });

  it("says of an earlier file what it is, not that its layers were deleted (D-258)", async () => {
    stubFetch({
      "GET /api/uploads/up1": {
        body: {
          upload: makeUpload({ earlierOf: { layer: ROADS, deletedAfter: null } }),
          jobs: [],
          layers: [],
        },
      },
    });
    renderAt("/files/uploads/up1", <UploadDetailPage id="up1" />);
    expect(await screen.findByText(/It is an earlier file of/, { exact: false })).toHaveTextContent(
      "No layer uses this file now. It is an earlier file of Roads, whose data was replaced since. Karta keeps it as the file before the present one, while the layer is there.",
    );
    expect(screen.queryByText(/have been deleted/)).toBeNull();
    expect(screen.getByRole("link", { name: "Roads" })).toHaveAttribute("href", "/layers/l1");
  });

  it("shows an upload with its jobs and layers", async () => {
    stubFetch({
      "GET /api/uploads/up1": {
        body: {
          upload: makeUpload(),
          jobs: [makeJob({ status: "succeeded" })],
          layers: [makeLayer({ id: "la", title: "Roads", sourceType: "upload", uploadId: "up1" })],
        },
      },
    });
    renderAt("/files/uploads/up1", <UploadDetailPage id="up1" />);
    expect(await screen.findByRole("heading", { name: "roads.gpkg" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Roads" })).toHaveAttribute("href", "/layers/la");
    expect(
      within(screen.getByRole("table", { name: "Jobs for this upload" })).getByRole("link", {
        name: "Load data",
      }),
    ).toHaveAttribute("href", "/jobs/job1");
  });
});

describe("Deleting an upload from its page (D-156)", () => {
  const detail = (overrides: Partial<UploadDetail> = {}) => ({
    upload: makeUpload(),
    jobs: [makeJob({ status: "succeeded" })],
    layers: [],
    ...overrides,
  });
  const openMenu = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    return screen.findByRole("menuitem", { name: /Delete upload/ });
  };

  it("asks first, deletes and goes to the uploads", async () => {
    const { calls } = stubFetch({
      "GET /api/uploads/up1": { body: detail() },
      "DELETE /api/uploads/up1": { status: 204 },
    });
    const { location } = renderAt("/files/uploads/up1", <UploadDetailPage id="up1" />);
    await userEvent.click(await openMenu());
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Delete “roads.gpkg”?");
    expect(dialog).toHaveTextContent("The stored file (5 MB) and its record are deleted.");
    expect(dialog).toHaveTextContent("Its jobs stay in the jobs list");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete upload" }));
    await findToast("roads.gpkg was deleted.");
    expect(location.history.at(-1)).toBe("/files/uploads");
  });

  it("shows the layers that use the file when the server refuses", async () => {
    stubFetch({
      "GET /api/uploads/up1": { body: detail() },
      "DELETE /api/uploads/up1": {
        status: 409,
        body: {
          error: "upload_in_use",
          message: "A layer uses this file.",
          layers: [{ id: "l1", slug: "roads", title: "Roads" }],
        },
      },
    });
    const { location } = renderAt("/files/uploads/up1", <UploadDetailPage id="up1" />);
    await userEvent.click(await openMenu());
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete upload" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("A layer uses this file. Used by: Roads");
    expect(within(alert).getByRole("link", { name: "Roads" })).toHaveAttribute(
      "href",
      "/layers/l1",
    );
    expect(location.history).toEqual(["/files/uploads/up1"]);
  });

  it.each([
    ["a layer", { upload: makeUpload({ inUse: "layer" }) }, "A layer uses this"],
    ["a job", { upload: makeUpload({ inUse: "job" }) }, "A job is still using this file."],
    ["the browser", { upload: makeUpload({ status: "pending" }) }, "Abort it in the uploads list"],
  ])("disables Delete while %s uses the file", async (_, overrides, hint) => {
    stubFetch({ "GET /api/uploads/up1": { body: detail(overrides) } });
    renderAt("/files/uploads/up1", <UploadDetailPage id="up1" />);
    const item = await openMenu();
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent(hint);
  });

  it("shows why an upload aborted a moment ago can't go yet", async () => {
    const message = "The upload was aborted a moment ago and may still be arriving.";
    stubFetch({
      "GET /api/uploads/up1": { body: detail({ upload: makeUpload({ status: "aborted" }) }) },
      "DELETE /api/uploads/up1": { status: 409, body: { error: "upload_pending", message } },
    });
    renderAt("/files/uploads/up1", <UploadDetailPage id="up1" />);
    await userEvent.click(await openMenu());
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).not.toHaveTextContent("stopped");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete upload" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
  });
});
