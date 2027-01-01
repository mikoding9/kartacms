/** The bulk bars of the list pages (D-145): tick rows, act, one toast. */
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsersPage } from "../access/UsersPage.tsx";
import { JobsPage } from "../activity/JobsPage.tsx";
import { UploadsPage } from "../activity/UploadsPage.tsx";
import type { ExportJson, Job, ShownUpload, UserJson } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { MyExportsPage } from "../exports/MyExportsPage.tsx";
import { LayersPage } from "../layers/LayersPage.tsx";
import { ADMIN, findToast, makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
import { clearToastsForTests } from "./toast.tsx";

afterEach(() => {
  clearToastsForTests();
  cleanup();
  vi.unstubAllGlobals();
});

const asAdmin = (ui: ReactNode) => <CurrentUserProvider user={ADMIN}>{ui}</CurrentUserProvider>;

const tick = async (name: string) =>
  userEvent.click(await screen.findByRole("checkbox", { name: `Select ${name}` }));

const bar = () => screen.getByRole("toolbar", { name: "Bulk actions" });

/** Confirms the open alert dialog with its button `label`. */
async function confirm(label: string) {
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.click(within(dialog).getByRole("button", { name: label }));
}

function makeJob(overrides: Partial<Job>): Job {
  return {
    id: "job1",
    type: "vector_ingest",
    status: "queued",
    progress: 0,
    layerId: null,
    layerIds: [],
    uploadId: null,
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

describe("Jobs bulk actions", () => {
  it("cancels only the queued or running jobs, and retries failed ones", async () => {
    const { calls } = stubFetch({
      "GET /api/jobs": {
        body: {
          jobs: [
            makeJob({ id: "a1", status: "running" }),
            makeJob({ id: "b2", status: "queued" }),
            makeJob({ id: "c3", status: "failed" }),
          ],
          total: 3,
        },
      },
      "POST /api/jobs/a1/cancel": { body: { job: makeJob({ id: "a1", status: "cancelled" }) } },
      "POST /api/jobs/b2/cancel": { body: { job: makeJob({ id: "b2", status: "cancelled" }) } },
      "POST /api/jobs/c3/retry": { body: { job: makeJob({ id: "c3", status: "queued" }) } },
    });
    renderAt("/jobs", asAdmin(<JobsPage />));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select all on this page" }));
    expect(bar()).toHaveTextContent("3 selected");
    await userEvent.click(within(bar()).getByRole("button", { name: "Cancel 2" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Cancel 2 jobs?");
    await confirm("Cancel jobs");
    await findToast("Cancelled 2 jobs.");
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual([
      "/api/jobs/a1/cancel",
      "/api/jobs/b2/cancel",
    ]);

    await tick("Load data c3");
    await userEvent.click(within(bar()).getByRole("button", { name: "Retry 1" }));
    await findToast("Retried 1 job.");
  });
});

function makeUpload(overrides: Partial<ShownUpload>): ShownUpload {
  return {
    id: "up1",
    filename: "roads.gpkg",
    size: 1024,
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

describe("Uploads bulk actions", () => {
  it("aborts the uploads still being sent", async () => {
    const { calls } = stubFetch({
      "GET /api/uploads": {
        body: {
          uploads: [
            makeUpload({ id: "p1", filename: "a.gpkg", status: "pending" }),
            makeUpload({ id: "d1", filename: "b.gpkg", status: "done" }),
          ],
          total: 2,
        },
      },
      "POST /api/uploads/p1/abort": { body: { upload: makeUpload({ status: "aborted" }) } },
    });
    renderAt("/files/uploads", asAdmin(<UploadsPage />));
    await tick("a.gpkg");
    await tick("b.gpkg");
    await userEvent.click(within(bar()).getByRole("button", { name: "Abort 1" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "the other 1 selected are left as they are",
    );
    await confirm("Abort uploads");
    await findToast("Aborted 1 upload.");
    expect(calls.some((call) => call.path === "/api/uploads/d1/abort")).toBe(false);
  });

  it("deletes the ticked uploads but those being sent, and says why others were kept (D-156)", async () => {
    const { calls } = stubFetch({
      "GET /api/uploads": {
        body: {
          uploads: [
            makeUpload({ id: "p1", filename: "a.gpkg", status: "pending" }),
            makeUpload({ id: "d1", filename: "b.gpkg" }),
            makeUpload({ id: "d2", filename: "c.gpkg", status: "processing" }),
            makeUpload({ id: "d3", filename: "d.gpkg", status: "aborted" }),
            makeUpload({ id: "d4", filename: "e.gpkg", status: "failed" }),
          ],
          total: 5,
        },
      },
      "DELETE /api/uploads/d3": {
        status: 409,
        body: { error: "upload_pending", message: "Try again in an hour." },
      },
      "DELETE /api/uploads/d4": { status: 204 },
      "DELETE /api/uploads/d1": {
        status: 409,
        body: {
          error: "upload_in_use",
          message: "Layers use this file.",
          layers: [
            { id: "l1", slug: "roads", title: "Roads" },
            { id: "l2", slug: "paths", title: "Paths" },
          ],
        },
      },
      "DELETE /api/uploads/d2": {
        status: 409,
        body: { error: "upload_in_use", message: "A job is reading this file.", layers: [] },
      },
    });
    renderAt("/files/uploads", asAdmin(<UploadsPage />));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select all on this page" }));
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete 4" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Delete 4 uploads?");
    // Count and size of what goes (D-258); an aborted upload has no file.
    expect(dialog).toHaveTextContent(
      "The 4 stored files (3 KB in all) and their records are deleted.",
    );
    expect(dialog).toHaveTextContent("Uploads still being sent are left as they are");
    expect(dialog).not.toHaveTextContent("stopped");
    expect(dialog).toHaveTextContent("No layer is deleted.");
    expect(dialog).not.toHaveTextContent("not uploaded by you");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    await confirm("Delete uploads");
    await findToast("Deleted 1 of 4 uploads; 3 failed");
    expect(calls.some((call) => call.path === "/api/uploads/p1")).toBe(false);
    const toasts = within(screen.getByRole("region", { name: "Notifications" }));
    expect(toasts.getByRole("link", { name: "Roads" })).toHaveAttribute("href", "/layers/l1");
    expect(toasts.getByRole("link", { name: "Paths" })).toHaveAttribute("href", "/layers/l2");
    const reasons = toasts.getAllByRole("listitem").map((item) => item.textContent);
    expect(reasons).toEqual([
      "b.gpkg: Layers use this file. Used by: Roads, Paths",
      "c.gpkg: A job is reading this file.",
      "d.gpkg: Try again in an hour.",
    ]);
  });

  it("counts and deletes only the files that nothing uses, and names the kept ones (D-258)", async () => {
    const roads = { id: "l1", slug: "roads", title: "Roads" };
    const { calls } = stubFetch({
      "GET /api/uploads": {
        body: {
          uploads: [
            makeUpload({ id: "u1", filename: "used.gpkg", size: 4096, inUse: "layer" }),
            makeUpload({ id: "u2", filename: "busy.gpkg", size: 4096, inUse: "job" }),
            makeUpload({ id: "u3", filename: "left.gpkg", size: 2048, mine: false }),
            makeUpload({
              id: "u4",
              filename: "before.gpkg",
              earlierOf: { layer: roads, deletedAfter: null },
            }),
          ],
          total: 4,
        },
      },
      "DELETE /api/uploads/u3": { status: 204 },
      "DELETE /api/uploads/u4": { status: 204 },
    });
    renderAt("/files/uploads", asAdmin(<UploadsPage />));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select all on this page" }));
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete 2" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Delete 2 uploads?");
    expect(dialog).toHaveTextContent(
      "The 2 stored files (3 KB in all) and their records are deleted.",
    );
    expect(dialog).toHaveTextContent(
      "2 selected files are still used by a layer or a job and are kept: used.gpkg, busy.gpkg.",
    );
    expect(dialog).toHaveTextContent(
      "1 of these files is an earlier file of a layer whose data was replaced since (before.gpkg).",
    );
    expect(dialog).toHaveTextContent(
      "1 of these files was not uploaded by you (left.gpkg): deleting it makes room for the person who did, not for you.",
    );
    await confirm("Delete uploads");
    await findToast("Deleted 2 uploads.");
    // Nothing is asked of the server that it would refuse.
    expect(
      calls
        .filter((call) => call.method === "DELETE")
        .map((call) => call.path)
        .sort(),
    ).toEqual(["/api/uploads/u3", "/api/uploads/u4"]);
  });

  it("offers no Delete when every ticked file is in use", async () => {
    stubFetch({
      "GET /api/uploads": {
        body: { uploads: [makeUpload({ inUse: "layer", layerCount: 1 })], total: 1 },
      },
    });
    renderAt("/files/uploads", asAdmin(<UploadsPage />));
    await tick("roads.gpkg");
    expect(within(bar()).getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  it("offers only Abort for uploads still being sent", async () => {
    stubFetch({
      "GET /api/uploads": { body: { uploads: [makeUpload({ status: "pending" })], total: 1 } },
    });
    renderAt("/files/uploads", asAdmin(<UploadsPage />));
    await tick("roads.gpkg");
    expect(within(bar()).getByRole("button", { name: "Delete" })).toBeDisabled();
    expect(within(bar()).getByRole("button", { name: "Abort 1" })).toBeEnabled();
  });
});

function makeExport(overrides: Partial<ExportJson>): ExportJson {
  return {
    id: "e1",
    jobId: null,
    layer: { id: "l1", slug: "roads", title: "Roads" },
    format: "gpkg",
    crs: "EPSG:4326",
    filters: null,
    filtersText: null,
    attributes: null,
    filename: "roads.gpkg",
    size: 2048,
    featureCount: 12,
    status: "succeeded",
    progress: 1,
    error: null,
    jobId: null,
    requestedBy: null,
    createdAt: "2026-12-21T10:00:00Z",
    expiresAt: "2026-12-28T10:00:00Z",
    stale: false,
    downloadable: true,
    downloadBlocked: null,
    ...overrides,
  };
}

describe("Exports bulk actions", () => {
  it("deletes the ticked exports and reports a partial failure", async () => {
    stubFetch({
      "GET /api/exports": {
        body: {
          exports: [
            makeExport({ id: "e1", filename: "one.gpkg" }),
            makeExport({ id: "e2", filename: "two.gpkg" }),
          ],
          total: 2,
        },
      },
      "DELETE /api/exports/e1": { status: 204 },
      "DELETE /api/exports/e2": {
        status: 409,
        body: { error: "export_running", message: "The export is still running." },
      },
    });
    renderAt("/files/exports", asAdmin(<MyExportsPage />));
    await tick("one.gpkg");
    await tick("two.gpkg");
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete" }));
    await confirm("Delete exports");
    await findToast("Deleted 1 of 2 exports; 1 failed");
    await findToast("The export is still running.");
  });
});

describe("Layers bulk actions", () => {
  it("makes layers private and deletes them", async () => {
    const roads = makeLayer({ id: "l1", title: "Roads", visibility: "public" });
    const rivers = makeLayer({ id: "l2", title: "Rivers", visibility: "public" });
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [roads, rivers], total: 2 } },
      "PATCH /api/layers/l1": { body: { layer: { ...roads, visibility: "private" } } },
      "PATCH /api/layers/l2": { body: { layer: { ...rivers, visibility: "private" } } },
      "DELETE /api/layers/l1": { body: { uploadDeleted: null } },
    });
    renderAt("/layers", asAdmin(<LayersPage />));
    await tick("Roads");
    await tick("Rivers");
    expect(within(bar()).getByRole("button", { name: "Make public" })).toBeDisabled();
    await userEvent.click(within(bar()).getByRole("button", { name: "Make private" }));
    await findToast("Made private 2 layers.");
    expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
      { visibility: "private" },
      { visibility: "private" },
    ]);

    await tick("Roads");
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Delete 1 layer?");
    expect(dialog).not.toHaveTextContent("uploaded files");
    await confirm("Delete layers");
    await findToast("Deleted 1 layer.");
  });

  const fileReply = (id: string, size: number) => ({
    body: { upload: makeUpload({ id, size }), jobs: [], layers: [] },
  });

  it("deletes the files of upload layers too, unless something else needs one (D-258)", async () => {
    const roads = makeLayer({ id: "l1", title: "Roads", sourceType: "upload", uploadId: "up1" });
    const paths = makeLayer({ id: "l2", title: "Paths", sourceType: "upload", uploadId: "up2" });
    const rivers = makeLayer({ id: "l3", title: "Rivers" });
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [roads, paths, rivers], total: 3 } },
      "GET /api/uploads/up1": fileReply("up1", 2048),
      "GET /api/uploads/up2": fileReply("up2", 1024),
      "DELETE /api/layers/l1": { body: { uploadDeleted: true } },
      // A layer that isn't ticked came from the same file: the layer goes, the file stays.
      "DELETE /api/layers/l2": ({ url }) =>
        url.includes("deleteUpload")
          ? { status: 409, body: { error: "upload_in_use", message: "In use.", layers: [] } }
          : { body: { uploadDeleted: null } },
      "DELETE /api/layers/l3": { body: { uploadDeleted: null } },
    });
    renderAt("/layers", asAdmin(<LayersPage />));
    await tick("Roads");
    await tick("Paths");
    await tick("Rivers");
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    const box = await within(dialog).findByRole("checkbox", {
      name: "Also delete the 2 uploaded files (3 KB in all)",
    });
    expect(box).toBeChecked();
    expect(box).toHaveAccessibleDescription(
      "A file that another layer or a job still uses is kept. Untick to keep every file. A kept file stays in Files › Uploads and goes on counting towards storage.",
    );
    // The same start as without files: on Cancel.
    await vi.waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    // The sentence follows the box.
    expect(dialog).toHaveTextContent(
      "Data loaded from uploaded files goes too. The 2 uploaded files are deleted too.",
    );
    await userEvent.click(box);
    expect(dialog).toHaveTextContent("The 2 uploaded files stay in Files › Uploads.");
    expect(dialog).not.toHaveTextContent("are deleted too");
    await userEvent.click(box);
    await confirm("Delete layers");
    // The toast says which file stayed, and why.
    await findToast("Deleted 3 layers");
    const toasts = within(screen.getByRole("region", { name: "Notifications" }));
    expect(toasts.getByText("1 uploaded file was kept, in Files › Uploads:")).toBeInTheDocument();
    expect(toasts.getByRole("listitem")).toHaveTextContent("The file of Paths: In use.");
    expect(toasts.getByRole("link", { name: "The file of Paths" })).toHaveAttribute(
      "href",
      "/files/uploads/up2",
    );
    expect(
      calls
        .filter((call) => call.method === "DELETE")
        .map((call) => call.url)
        .sort(),
    ).toEqual([
      "/api/layers/l1?deleteUpload=up1",
      "/api/layers/l2",
      "/api/layers/l2?deleteUpload=up2",
      "/api/layers/l3",
    ]);
  });

  it("deletes layers of one file in turn, and the file with the last; the question names it once", async () => {
    const shared = { sourceType: "upload", uploadId: "up1" } as const;
    const layers = [
      makeLayer({ id: "l1", title: "Roads", ...shared }),
      makeLayer({ id: "l2", title: "Paths", ...shared }),
      makeLayer({ id: "l3", title: "Rails", ...shared }),
    ];
    // As the server: the file goes only with the last layer that came from it.
    const living = new Set(layers.map((layer) => layer.id));
    let together = 0;
    let most = 0;
    const remove = (id: string) => (request: { url: string }) => {
      most = Math.max(most, ++together);
      queueMicrotask(() => together--);
      if (request.url.includes("deleteUpload") && living.size > 1) {
        return {
          status: 409,
          body: { error: "upload_in_use", message: "Another layer uses it.", layers: [] },
        };
      }
      living.delete(id);
      return { body: { uploadDeleted: request.url.includes("deleteUpload") ? true : null } };
    };
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers, total: 3 } },
      "GET /api/uploads/up1": fileReply("up1", 2048),
      "DELETE /api/layers/l1": remove("l1"),
      "DELETE /api/layers/l2": remove("l2"),
      "DELETE /api/layers/l3": remove("l3"),
      "GET /api/me/storage": { body: { used: 0, unused: 0, limit: null, unusedDays: 30 } },
    });
    renderAt("/layers", asAdmin(<LayersPage />));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select all on this page" }));
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    const box = await within(dialog).findByRole("checkbox", {
      name: "Also delete the uploaded file (2 KB)",
    });
    expect(box).toBeChecked();
    expect(dialog).toHaveTextContent("The uploaded file is deleted too.");
    // Where kept files are deleted after some days, the question says so.
    await userEvent.click(box);
    expect(dialog).toHaveTextContent("The uploaded file stays in Files › Uploads for 30 days.");
    expect(box).toHaveAccessibleDescription(
      "A file that another layer or a job still uses is kept. Untick to keep the file. A kept file stays in Files › Uploads for 30 days and counts towards storage until then.",
    );
    await userEvent.click(box);
    await confirm("Delete layers");
    await findToast("Deleted 3 layers.");
    // One after the other, and only the last names the file: no refusal, and the file is gone.
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual([
      "/api/layers/l1",
      "/api/layers/l2",
      "/api/layers/l3?deleteUpload=up1",
    ]);
    expect(most).toBe(1);
  });

  it("says before the fact that a file stays which a layer outside the choice uses, and does not ask for it", async () => {
    const roads = makeLayer({ id: "l1", title: "Roads", sourceType: "upload", uploadId: "up1" });
    const paths = makeLayer({ id: "l2", title: "Paths", sourceType: "upload", uploadId: "up2" });
    const rails = makeLayer({ id: "l3", title: "Rails", sourceType: "upload", uploadId: "up2" });
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [roads, paths, rails], total: 3 } },
      "GET /api/uploads/up1": fileReply("up1", 2048),
      // Two layers use it, and only one of them is ticked.
      "GET /api/uploads/up2": {
        body: {
          upload: makeUpload({ id: "up2", size: 4096, layerCount: 2 }),
          jobs: [],
          layers: [],
        },
      },
      "DELETE /api/layers/l1": { body: { uploadDeleted: true } },
      "DELETE /api/layers/l2": { body: { uploadDeleted: null } },
    });
    renderAt("/layers", asAdmin(<LayersPage />));
    await tick("Roads");
    await tick("Paths");
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    // Only the file that goes is counted.
    expect(
      await within(dialog).findByRole("checkbox", { name: "Also delete the uploaded file (2 KB)" }),
    ).toBeChecked();
    expect(dialog).toHaveTextContent(
      "The uploaded file is deleted too. 1 uploaded file is kept: another layer uses it.",
    );
    await confirm("Delete layers");
    await findToast("Deleted 2 layers.");
    expect(
      calls
        .filter((call) => call.method === "DELETE")
        .map((call) => call.url)
        .sort(),
    ).toEqual(["/api/layers/l1?deleteUpload=up1", "/api/layers/l2"]);
  });

  it("keeps the files when asked to, and still says why a layer could not be deleted", async () => {
    const roads = makeLayer({ id: "l1", title: "Roads", sourceType: "upload", uploadId: "up1" });
    const paths = makeLayer({ id: "l2", title: "Paths", sourceType: "upload", uploadId: "up2" });
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [roads, paths], total: 2 } },
      "DELETE /api/layers/l1": { body: { uploadDeleted: null } },
      "DELETE /api/layers/l2": {
        status: 409,
        body: { error: "layer_in_use", message: "Other people's maps use it.", otherMaps: 1 },
      },
    });
    renderAt("/layers", asAdmin(<LayersPage />));
    await tick("Roads");
    await tick("Paths");
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    // Without a size while the files can't be read.
    await userEvent.click(
      within(dialog).getByRole("checkbox", { name: "Also delete the 2 uploaded files" }),
    );
    await confirm("Delete layers");
    await findToast("Deleted 1 of 2 layers; 1 failed");
    // A refusal that is not about the file is not tried again.
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual([
      "/api/layers/l1",
      "/api/layers/l2",
    ]);
  });
});

function makeUser(overrides: Partial<UserJson>): UserJson {
  return {
    id: "u1",
    name: "Ada Admin",
    email: "ada@example.org",
    role: "admin",
    teams: [],
    status: "active",
    personalTeam: null,
    hasPassword: true,
    invitePending: false,
    storageUsed: 0,
    signsInWith: ["password"],
    deletionStarted: false,
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

describe("Users bulk actions", () => {
  it("never offers yourself, and disables the others", async () => {
    const me = makeUser({ id: ADMIN.id, name: "Me Myself" });
    const vera = makeUser({ id: "u3", name: "Vera Viewer", role: "viewer" });
    const { calls } = stubFetch({
      "GET /api/users": { body: { users: [me, vera] } },
      "GET /api/teams": { body: { teams: [] } },
      "PATCH /api/users/u3": { body: { user: { ...vera, status: "disabled" } } },
    });
    renderAt("/access/users", asAdmin(<UsersPage />));
    expect(await screen.findByRole("checkbox", { name: "Select Me Myself" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await tick("Vera Viewer");
    expect(within(bar()).getByRole("button", { name: "Enable" })).toBeDisabled();
    await userEvent.click(within(bar()).getByRole("button", { name: "Disable" }));
    await confirm("Disable");
    await findToast("Disabled 1 user.");
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ status: "disabled" });
  });
});
