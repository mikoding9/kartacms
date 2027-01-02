import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job, Layer, LayerFile, Upload, UploadSettings } from "../api/types.ts";
import { createFakeXhr } from "../test/fakeXhr.ts";
import { chooseSystem, systemsList } from "../test/systems.ts";
import {
  ADMIN,
  makeLayer,
  PUBLISHER,
  renderAt,
  type StubRoutes,
  stubFetch,
} from "../test/utils.tsx";
import { DataSourceSection } from "./DataSourceSection.tsx";

const current = vi.hoisted(() => ({ user: null as unknown }));
vi.mock("../auth/RequireSession.tsx", () => ({ useCurrentUser: () => current.user }));

beforeEach(() => {
  current.user = ADMIN;
});
afterEach(() => vi.unstubAllGlobals());

const layer = makeLayer({
  sourceType: "upload",
  sourceSchema: "karta_data",
  sourceTable: "roads_1",
  uploadId: "up0",
});
const FILES_PATH = `/api/layers/${layer.id}/files`;

const SETTINGS: UploadSettings = {
  maxBytes: 1000,
  multipartThreshold: 500,
  partSize: 100,
  extensions: [".gpkg", ".geojson", ".zip", ".tif"],
  vectorExtensions: [".gpkg", ".geojson", ".zip"],
  rasterExtensions: [".tif", ".tiff"],
};

const UPLOAD: Upload = {
  id: "up1",
  filename: "roads.gpkg",
  size: 10,
  contentType: "application/geopackage+sqlite3",
  status: "pending",
  error: null,
  createdAt: "2026-12-21T10:00:00Z",
  updatedAt: "2026-12-21T10:00:00Z",
  uploadedBy: { id: "u1", name: "Ada" },
  team: null,
};

const JOB: Job = {
  id: "job1",
  type: "vector_ingest",
  status: "queued",
  progress: 0,
  layerId: layer.id,
  layerIds: [],
  uploadId: "up1",
  result: null,
  error: null,
  attempts: 0,
  createdAt: "2026-12-21T10:00:00Z",
  startedAt: null,
  finishedAt: null,
  createdBy: { id: "u1", name: "Ada" },
};

const fileEntry = (n: number, overrides: Partial<LayerFile> = {}): LayerFile => ({
  jobId: `j${n}`,
  type: "vector_ingest",
  action: "replace",
  uploadId: `up-${n}`,
  filename: `roads-${n}.gpkg`,
  size: 2048,
  finishedAt: `2026-12-${String(20 - n).padStart(2, "0")}T10:00:00Z`,
  current: false,
  ...overrides,
});

const FILES: LayerFile[] = [
  fileEntry(0, { current: true, uploadId: "up0", filename: "roads-now.gpkg" }),
  fileEntry(1),
  // Deleted: the job still names the upload, but there is no page to link to (D-156).
  fileEntry(2, { filename: null }),
  fileEntry(3),
  fileEntry(4, { action: "load" }),
];

function setup(routes: StubRoutes = {}, target: Layer = layer) {
  const xhr = createFakeXhr();
  vi.stubGlobal("XMLHttpRequest", xhr.Xhr);
  const stub = stubFetch({
    [`GET /api/layers/${target.id}/files`]: { body: { files: FILES } },
    "GET /api/uploads/settings": { body: SETTINGS },
    "GET /api/coordinate-systems": systemsList,
    "POST /api/uploads": {
      status: 201,
      body: { upload: UPLOAD, method: "single", url: "https://s3.test/object", headers: {} },
    },
    "POST /api/uploads/up1/complete": {
      body: { upload: { ...UPLOAD, status: "uploaded" }, job: JOB },
    },
    "POST /api/uploads/up1/abort": { body: { upload: { ...UPLOAD, status: "aborted" } } },
    "GET /api/jobs/job1": { body: { job: JOB } },
    "GET /api/teams": {
      body: {
        teams: [
          {
            id: "r-field",
            name: "Field team",
            description: null,
            memberCount: 1,
            layerCount: 0,
            mapCount: 0,
            createdAt: "2026-12-01T10:00:00Z",
          },
        ],
      },
    },
    [`GET /api/layers/${target.id}`]: { body: { layer: target } },
    "GET /api/layers": { body: { layers: [target] } },
    "GET /api/jobs": { body: { jobs: [] } },
    "GET /api/uploads": { body: { uploads: [] } },
    "GET /api/uploads/up1": { body: { upload: UPLOAD, jobs: [JOB], layers: [] } },
    ...routes,
  });
  const rendered = renderAt(`/layers/${target.id}`, <DataSourceSection layer={target} />);
  return { ...stub, ...rendered, xhr };
}

const events = userEvent.setup({ applyAccept: false });
const changeIn = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: "Change the coordinate system" });
const file = (size: number, name = "roads.gpkg") => new File(["x".repeat(size)], name);

async function openDialog() {
  await events.click(await screen.findByRole("button", { name: /Replace data/ }));
  return screen.findByRole("dialog");
}

async function pickAndReplace(dialog: HTMLElement, picked = file(10)) {
  await events.upload(await within(dialog).findByLabelText("New file"), picked);
  await events.click(within(dialog).getByRole("button", { name: "Upload and replace" }));
}

const succeeded = (result: Job["result"]): Job => ({
  ...JOB,
  status: "succeeded",
  progress: 1,
  result,
  finishedAt: "2026-12-21T10:05:00Z",
});

describe("Data source section", () => {
  it("shows the current file and the earlier ones, collapsed beyond three", async () => {
    setup();
    const section = await screen.findByRole("region", { name: "Data source" });
    expect(await within(section).findByRole("link", { name: "roads-now.gpkg" })).toHaveAttribute(
      "href",
      "/files/uploads/up0",
    );
    expect(within(section).getByText("2 KB")).toBeInTheDocument();
    const earlier = within(section).getByRole("list", { name: "Earlier files" });
    expect(within(earlier).getAllByRole("listitem")).toHaveLength(3);
    expect(within(earlier).getByText("A deleted upload")).toBeInTheDocument();
    expect(within(earlier).queryByRole("link", { name: "A deleted upload" })).toBeNull();
    await events.click(within(section).getByRole("button", { name: "Show all 4 earlier files" }));
    expect(within(earlier).getAllByRole("listitem")).toHaveLength(4);
    expect(within(earlier).getByText("First load")).toBeInTheDocument();
  });

  it("says when the layer started without a file", async () => {
    setup({ [`GET ${FILES_PATH}`]: { body: { files: [] } } });
    expect(
      await screen.findByText(/This layer started empty, without a file\./),
    ).toBeInTheDocument();
  });
});

describe("Replace data as a publisher (D-169)", () => {
  it("sends the file for a team that manages the layer, and says a row rule is an admin's", async () => {
    current.user = PUBLISHER;
    const { calls } = setup({}, { ...layer, managedBy: [{ id: "t-field", name: "Field" }] });
    const dialog = await openDialog();
    expect(
      await within(dialog).findByRole("checkbox", { name: "Reset settings that no longer fit" }),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/only an admin can remove a rule/)).toBeInTheDocument();
    await pickAndReplace(dialog);
    await vi.waitFor(() =>
      expect(calls.find((call) => call.path === "/api/uploads")?.body).toMatchObject({
        teamId: "t-field",
      }),
    );
  });

  it("explains a refusal over a row rule", async () => {
    current.user = PUBLISHER;
    setup(
      {
        "POST /api/uploads/up1/complete": {
          status: 403,
          body: { error: "row_rule_admin_only", message: "x" },
        },
      },
      { ...layer, managedBy: [{ id: "t-field", name: "Field" }] },
    );
    const dialog = await openDialog();
    await pickAndReplace(dialog);
    expect(
      await within(dialog).findByText(/only an admin can do that\. Ask an admin\./),
    ).toBeInTheDocument();
  });
});

describe("Replace data dialog", () => {
  it("offers the vector formats, a table field, the opt-in and the mode's note", async () => {
    setup();
    const dialog = await openDialog();
    const input = await within(dialog).findByLabelText("New file");
    expect(input).toHaveAttribute("accept", ".gpkg,.geojson,.zip");
    expect(within(dialog).getByLabelText("Table in the file")).toHaveValue("");
    expect(
      within(dialog).getByRole("checkbox", {
        name: "Remove permissions and settings that no longer fit",
      }),
    ).not.toBeChecked();
    expect(within(dialog).getByText(/teams whose row rule uses a missing column/)).toBeVisible();
    expect(within(dialog).getByText("Maps show the new data at once.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Upload and replace" })).toBeDisabled();

    await events.upload(input, file(10, "dem.tif"));
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "“dem.tif” is not a vector file. Upload one of: .gpkg, .geojson, .zip.",
    );
  });

  it("notes what happens to a cached or published layer", async () => {
    setup({}, { ...layer, mode: "published" });
    let dialog = await openDialog();
    expect(
      within(dialog).getByText(
        "The layer is rebuilt automatically; the current build serves until then.",
      ),
    ).toBeInTheDocument();
    await events.keyboard("{Escape}");
    vi.unstubAllGlobals();
    cleanup();
    setup({}, { ...layer, mode: "cached" });
    dialog = await openDialog();
    expect(within(dialog).getByText("Cached tiles are rebuilt.")).toBeInTheDocument();
  });

  it("uploads for the layer, follows the job and summarises the result", async () => {
    const result = {
      tables: ["roads_2"],
      replaced_table: "roads_1",
      columns_added: ["surface"],
      columns_removed: ["lanes"],
      features_before: 1200,
      features_after: 1350,
      removed_permissions: [{ id: "p1", team_id: "r-field", action: "read" }],
      reset: ["time_attribute"],
      style_warnings: [{ style_id: "s1", style_name: "By lanes", columns: ["lanes"] }],
      rebuild_job_id: "job2",
    };
    const { calls } = setup({ "GET /api/jobs/job1": { body: { job: succeeded(result) } } });
    const dialog = await openDialog();
    await events.type(within(dialog).getByLabelText("Table in the file"), " roads ");
    await events.click(
      within(dialog).getByRole("checkbox", {
        name: "Remove permissions and settings that no longer fit",
      }),
    );
    await pickAndReplace(dialog);

    expect(await within(dialog).findByText("The data was replaced")).toBeInTheDocument();
    expect(calls.find((c) => c.path === "/api/uploads/up1/complete")?.body).toEqual({
      replaceLayerId: layer.id,
      sourceTable: "roads",
      allowDroppedColumns: true,
    });
    expect(within(dialog).getByText("surface")).toBeInTheDocument();
    expect(within(dialog).getAllByText("lanes")).not.toHaveLength(0);
    expect(within(dialog).getByText("1,200 → 1,350")).toBeInTheDocument();
    expect(await within(dialog).findByText("Field team")).toBeInTheDocument();
    expect(within(dialog).getByText("1 permission was removed")).toBeInTheDocument();
    expect(within(dialog).getByText("The time attribute was cleared.")).toBeInTheDocument();
    const warnings = within(dialog).getByRole("list", { name: "Style warnings" });
    expect(within(warnings).getByRole("link", { name: "By lanes" })).toHaveAttribute(
      "href",
      `/layers/${layer.id}/styles/s1`,
    );
    expect(within(dialog).getByText("Rebuild started")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Open the Publishing tab" })).toHaveAttribute(
      "href",
      `/layers/${layer.id}/publishing`,
    );
    // What is on screen about the layer (here its files) is fetched again.
    await vi.waitFor(() => expect(calls.filter((c) => c.path === FILES_PATH)).toHaveLength(2));
  });

  describe("when features have photos and files (D-186)", () => {
    const withFiles = { ...layer, effectiveFeatureId: "karta_fid" };
    const SUMMARY = `GET /api/layers/${layer.id}/attachments/summary`;
    const COMPLETE = "POST /api/uploads/up1/complete";
    const lost = { status: 409, body: { error: "attachments_lost", message: "Lost.", count: 4 } };
    const done = { body: { upload: { ...UPLOAD, status: "uploaded" }, job: JOB } };

    it("needs a tick that says how many are lost, before the upload", async () => {
      const answers = [{ ...lost, body: { ...lost.body, count: 3 } }, done];
      const { calls } = setup(
        { [SUMMARY]: { body: { count: 3, bytes: 10 } }, [COMPLETE]: () => answers.shift() ?? done },
        withFiles,
      );
      const dialog = await openDialog();
      const tick = await within(dialog).findByRole("checkbox", {
        name: "Remove 3 photos and files",
      });
      await pickAndReplace(dialog);
      expect(calls.some((c) => c.method === "POST")).toBe(false);
      await events.click(tick);
      await events.click(within(dialog).getByRole("button", { name: "Upload and replace" }));
      // Agreed to only once the server has said how many there are now, without asking again.
      await vi.waitFor(() =>
        expect(calls.filter((c) => c.path.endsWith("/complete")).map((c) => c.body)).toEqual([
          { replaceLayerId: layer.id },
          { replaceLayerId: layer.id, dropAttachments: true },
        ]),
      );
    });

    it("asks again when there are more than were ticked by the end of the upload", async () => {
      const { calls } = setup(
        { [SUMMARY]: { body: { count: 3, bytes: 10 } }, [COMPLETE]: lost },
        withFiles,
      );
      const dialog = await openDialog();
      await events.click(
        await within(dialog).findByRole("checkbox", { name: "Remove 3 photos and files" }),
      );
      await pickAndReplace(dialog);
      expect(await within(dialog).findByText(/4 photos and files by now/)).toBeInTheDocument();
      expect(calls.filter((c) => c.path.endsWith("/complete")).map((c) => c.body)).toEqual([
        { replaceLayerId: layer.id },
      ]);
    });

    it("asks again, without sending the file again, when some were added meanwhile", async () => {
      let asked = 0;
      const { calls, xhr } = setup(
        {
          [SUMMARY]: { body: { count: 0, bytes: 0 } },
          [COMPLETE]: () => {
            asked += 1;
            return asked === 1 ? lost : done;
          },
        },
        withFiles,
      );
      const dialog = await openDialog();
      await pickAndReplace(dialog);
      expect(await within(dialog).findByText(/4 photos and files by now/)).toBeInTheDocument();
      await events.click(within(dialog).getByRole("button", { name: "Remove them and replace" }));
      await vi.waitFor(() => expect(asked).toBe(2));
      expect(calls.filter((c) => c.path.endsWith("/complete")).at(-1)?.body).toEqual({
        replaceLayerId: layer.id,
        dropAttachments: true,
      });
      expect(xhr.requests).toHaveLength(1);
      expect(calls.some((c) => c.path.endsWith("/abort"))).toBe(false);
    });

    it("keeps them, or cancels, while it asks", async () => {
      for (const name of ["Keep them", "Cancel upload"]) {
        const { calls, unmount } = setup(
          { [SUMMARY]: { body: { count: 0, bytes: 0 } }, [COMPLETE]: lost },
          withFiles,
        );
        const dialog = await openDialog();
        await pickAndReplace(dialog);
        await within(dialog).findByText(/4 photos and files by now/);
        await events.click(within(dialog).getByRole("button", { name }));
        await vi.waitFor(() =>
          expect(calls.filter((c) => c.path.endsWith("/abort"))).toHaveLength(1),
        );
        expect(calls.filter((c) => c.path.endsWith("/complete"))).toHaveLength(1);
        expect(await within(dialog).findByLabelText("New file")).toBeInTheDocument();
        unmount();
      }
    });
  });

  it("takes a CSV's coordinate system and says how many rows were skipped", async () => {
    const result = {
      tables: ["roads_2"],
      columns_added: [],
      columns_removed: [],
      features_before: 10,
      features_after: 8,
      skipped_features: 2,
      read_as: "windows-1252",
    };
    const { calls } = setup({
      "GET /api/uploads/settings": {
        body: { ...SETTINGS, vectorExtensions: [...(SETTINGS.vectorExtensions ?? []), ".csv"] },
      },
      "GET /api/jobs/job1": { body: { job: succeeded(result) } },
    });
    const dialog = await openDialog();
    expect(within(dialog).queryByText(/^Coordinate system/)).not.toBeInTheDocument();
    await events.upload(await within(dialog).findByLabelText("New file"), file(10, "roads.csv"));
    expect(
      within(dialog).getByText("A CSV needs a lat and lon column (or x and y), or a WKT column."),
    ).toBeInTheDocument();
    await chooseSystem(events, () => changeIn(dialog), "32748");
    await events.click(within(dialog).getByRole("button", { name: "Upload and replace" }));

    expect(await within(dialog).findByText("The data was replaced")).toBeInTheDocument();
    expect(calls.find((c) => c.path === "/api/uploads/up1/complete")?.body).toEqual({
      replaceLayerId: layer.id,
      sourceSrid: 32748,
    });
    expect(within(dialog).getByText("10 → 8")).toBeInTheDocument();
    expect(within(dialog).getByText("Skipped 2 rows without coordinates")).toBeInTheDocument();
    expect(within(dialog).getByText(/^Read as Windows-1252, because/)).toBeInTheDocument();
  });

  it("refuses a file that does not fit in the person's storage (D-196)", async () => {
    const { calls } = setup({ "GET /api/me/storage": { body: { used: 95, limit: 100 } } });
    const dialog = await openDialog();
    expect(await within(dialog).findByText("You use 95 B of 100 B.")).toBeInTheDocument();
    await events.upload(await within(dialog).findByLabelText("New file"), file(6));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("you have 5 B left of your 100 B");
    // Or a smaller file that replaces a larger one seems refused without a reason.
    expect(alert).toHaveTextContent(
      "The new file needs room beside the present one until it is loaded.",
    );
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("shows an SRID PostGIS does not know beside the field", async () => {
    const message = "PostGIS does not know the coordinate system with SRID 99999.";
    setup({
      "GET /api/uploads/settings": {
        body: { ...SETTINGS, vectorExtensions: [...(SETTINGS.vectorExtensions ?? []), ".csv"] },
      },
      "POST /api/uploads/up1/complete": {
        status: 422,
        body: { error: "srid_not_found", message },
      },
    });
    const dialog = await openDialog();
    await events.upload(await within(dialog).findByLabelText("New file"), file(10, "roads.csv"));
    await chooseSystem(events, () => changeIn(dialog), "32748");
    await events.click(within(dialog).getByRole("button", { name: "Upload and replace" }));
    expect(await within(dialog).findByText(message)).toBeInTheDocument();
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText("Coordinate system")).toHaveValue("WGS 84 / UTM zone 48S");
  });

  it("loads the file again with a system when that was the problem (D-281)", async () => {
    const error = "This file doesn't say which coordinate system it uses.";
    let job: Job = {
      ...JOB,
      status: "failed",
      error,
      result: { problem: "coordinate_system" },
      finishedAt: "2026-12-21T10:01:00Z",
    };
    const { calls } = setup({
      "GET /api/jobs/job1": () => ({ body: { job } }),
      "POST /api/jobs/job1/retry": () => {
        const queued = { ...JOB };
        job = { ...succeeded({ tables: ["roads_2"] }), finishedAt: "2026-12-21T10:09:00Z" };
        return { body: { job: queued, layers: [] } };
      },
    });
    const dialog = await openDialog();
    await pickAndReplace(dialog);
    expect(await within(dialog).findByText(error)).toBeInTheDocument();
    await vi.waitFor(() => expect(calls.filter((c) => c.path === FILES_PATH)).toHaveLength(2));
    const load = within(dialog).getByRole("button", { name: "Load with this system" });
    expect(load).toBeDisabled();
    await chooseSystem(events, null, "32748");
    await events.click(load);
    expect(
      await within(dialog).findByText("The data was replaced", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(calls.find((c) => c.path === "/api/jobs/job1/retry")?.body).toEqual({
      sourceSrid: 32748,
    });
    // The same job ended again, with new data: what is on screen is fetched again.
    await vi.waitFor(() => expect(calls.filter((c) => c.path === FILES_PATH)).toHaveLength(3));
  });

  it("shows the job's progress while it runs", async () => {
    setup({
      "GET /api/jobs/job1": { body: { job: { ...JOB, status: "running", progress: 0.4 } } },
    });
    const dialog = await openDialog();
    await pickAndReplace(dialog);
    expect(await within(dialog).findByText(/Loading the new data/)).toBeInTheDocument();
    expect(within(dialog).getByRole("progressbar", { name: "Job progress" })).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      "/jobs/job1",
    );
  });

  it("shows why the job failed", async () => {
    const error =
      'The new data is missing columns: "lanes" (used by 1 row rule). To go ahead, replace again and allow removing what no longer fits.';
    setup({
      "GET /api/jobs/job1": {
        body: { job: { ...JOB, status: "failed", error, finishedAt: "2026-12-21T10:05:00Z" } },
      },
    });
    const dialog = await openDialog();
    await pickAndReplace(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("The replace failed");
    expect(alert).toHaveTextContent(error);
    await events.click(within(dialog).getByRole("button", { name: "Try another file" }));
    expect(await within(dialog).findByLabelText("New file")).toBeInTheDocument();
  });

  it.each([
    [
      409,
      "replace_active",
      "Data for this layer is already being replaced or built. Wait until it ends.",
    ],
    [400, "kind_mismatch", "This layer is a vector layer; the file is a raster."],
    [
      409,
      "layer_not_replaceable",
      "Only a layer made from an upload can have its data replaced. Use Refresh for a registered table.",
    ],
  ])("shows the server's %s %s", async (status, code, message) => {
    const { calls } = setup({
      "POST /api/uploads/up1/complete": { status, body: { error: code, message } },
    });
    const dialog = await openDialog();
    await pickAndReplace(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("The data could not be replaced");
    expect(alert).toHaveTextContent(message);
    expect(calls.map((call) => call.path)).toContain("/api/uploads/up1/abort");
    // The form stays, to try again.
    expect(within(dialog).getByRole("button", { name: "Upload and replace" })).toBeInTheDocument();
  });

  it("says that a replace already runs before the file is sent", async () => {
    const message = "Data for this layer is already being replaced or built. Wait until it ends.";
    const { calls, xhr } = setup({
      "POST /api/uploads": { status: 409, body: { error: "replace_active", message } },
    });
    const dialog = await openDialog();
    await pickAndReplace(dialog);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("The data could not be replaced");
    expect(alert).toHaveTextContent(message);
    // The first request named the layer, and nothing went to storage.
    expect(calls.find((c) => c.path === "/api/uploads" && c.method === "POST")?.body).toMatchObject(
      { replaceLayerId: layer.id },
    );
    expect(xhr.requests).toHaveLength(0);
    expect(calls.some((c) => c.path.endsWith("/abort"))).toBe(false);
    expect(within(dialog).getByRole("button", { name: "Upload and replace" })).toBeInTheDocument();
  });

  it("asks about photos and files it could not count, before the file is sent (D-186)", async () => {
    const withFiles = { ...layer, effectiveFeatureId: "karta_fid" };
    const lost = { status: 409, body: { error: "attachments_lost", message: "Lost.", count: 4 } };
    const starts = [lost];
    const { calls, xhr } = setup(
      {
        [`GET /api/layers/${layer.id}/attachments/summary`]: { status: 500, body: {} },
        "POST /api/uploads": () =>
          starts.shift() ?? {
            status: 201,
            body: { upload: UPLOAD, method: "single", url: "https://s3.test/object", headers: {} },
          },
        // As many as agreed to before the file went: not asked again.
        "POST /api/uploads/up1/complete": ({ body }) =>
          (body as { dropAttachments?: boolean }).dropAttachments
            ? { body: { upload: { ...UPLOAD, status: "uploaded" }, job: JOB } }
            : lost,
      },
      withFiles,
    );
    const dialog = await openDialog();
    await pickAndReplace(dialog);
    expect(await within(dialog).findByText(/The new file isn't sent yet/)).toBeInTheDocument();
    expect(xhr.requests).toHaveLength(0);
    await events.click(within(dialog).getByRole("button", { name: "Remove them and replace" }));
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.path.endsWith("/complete")).map((c) => c.body)).toEqual([
        { replaceLayerId: layer.id },
        { replaceLayerId: layer.id, dropAttachments: true },
      ]),
    );
    expect(xhr.requests).toHaveLength(1);
    expect(screen.queryByText(/The new file is already sent/)).not.toBeInTheDocument();
  });

  it("takes raster files for a raster, without the vector options, and sends a zip's kind", async () => {
    const raster = makeLayer({
      kind: "raster",
      sourceType: "upload",
      sourceSchema: null,
      sourceTable: null,
      mode: "published",
      uploadId: "up0",
    });
    const { calls } = setup(
      {
        "GET /api/jobs/job1": {
          body: {
            job: succeeded({ settings_source: "kept" }),
          },
        },
      },
      raster,
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByLabelText("New file")).toHaveAttribute(
      "accept",
      ".tif,.tiff,.zip",
    );
    expect(within(dialog).queryByLabelText("Table in the file")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(dialog).getByText(/The raster is processed again/)).toBeInTheDocument();
    await pickAndReplace(dialog, file(10, "dem.zip"));
    expect(await within(dialog).findByText("The data was replaced")).toBeInTheDocument();
    expect(calls.find((c) => c.path === "/api/uploads/up1/complete")?.body).toEqual({
      kind: "raster",
      replaceLayerId: raster.id,
    });
    expect(within(dialog).getByText("With the layer's settings, kept.")).toBeInTheDocument();
    expect(within(dialog).queryByText("Columns added")).not.toBeInTheDocument();
  });
});
