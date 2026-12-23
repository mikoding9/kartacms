/** The bulk bars of the list pages (D-145): tick rows, act, one toast. */
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsersPage } from "../access/UsersPage.tsx";
import { JobsPage } from "../activity/JobsPage.tsx";
import { UploadsPage } from "../activity/UploadsPage.tsx";
import type { ExportJson, Job, Upload, UserJson } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { MyExportsPage } from "../exports/MyExportsPage.tsx";
import { LayersPage } from "../layers/LayersPage.tsx";
import { ADMIN, EDITOR, findToast, makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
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
    uploadId: null,
    result: null,
    error: null,
    attempts: 0,
    createdAt: "2026-12-21T10:00:00Z",
    startedAt: null,
    finishedAt: null,
    createdBy: "u1",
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

    await tick("Vector ingest c3");
    await userEvent.click(within(bar()).getByRole("button", { name: "Retry 1" }));
    await findToast("Retried 1 job.");
  });
});

function makeUpload(overrides: Partial<Upload>): Upload {
  return {
    id: "up1",
    filename: "roads.gpkg",
    size: 1024,
    contentType: "application/geopackage+sqlite3",
    status: "done",
    error: null,
    createdAt: "2026-12-21T10:00:00Z",
    updatedAt: "2026-12-21T10:05:00Z",
    uploadedBy: "u1",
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
    expect(dialog).toHaveTextContent("Uploads still being sent are left as they are");
    expect(dialog).not.toHaveTextContent("stopped");
    expect(dialog).toHaveTextContent("a layer or a running job still uses are kept");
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

  it("offers only Abort for uploads still being sent", async () => {
    stubFetch({
      "GET /api/uploads": { body: { uploads: [makeUpload({ status: "pending" })], total: 1 } },
    });
    renderAt("/files/uploads", asAdmin(<UploadsPage />));
    await tick("roads.gpkg");
    expect(within(bar()).getByRole("button", { name: "Delete" })).toBeDisabled();
    expect(within(bar()).getByRole("button", { name: "Abort 1" })).toBeEnabled();
  });

  it("offers no checkboxes to non-admins", async () => {
    stubFetch({ "GET /api/uploads": { body: { uploads: [makeUpload({})], total: 1 } } });
    renderAt(
      "/files/uploads",
      <CurrentUserProvider user={EDITOR}>
        <UploadsPage />
      </CurrentUserProvider>,
    );
    expect(await screen.findByRole("link", { name: "roads.gpkg" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /^Select/ })).toBeNull();
  });
});

function makeExport(overrides: Partial<ExportJson>): ExportJson {
  return {
    id: "e1",
    layer: { id: "l1", slug: "roads", title: "Roads" },
    format: "gpkg",
    crs: "EPSG:4326",
    filters: null,
    filtersText: null,
    attributes: null,
    filename: "roads.gpkg",
    sizeBytes: 2048,
    featureCount: 12,
    status: "succeeded",
    progress: 1,
    error: null,
    createdAt: "2026-12-21T10:00:00Z",
    expiresAt: "2026-12-28T10:00:00Z",
    stale: false,
    downloadable: true,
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
      "DELETE /api/layers/l1": { status: 204 },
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

  it("says the files are kept when an upload layer is selected (D-156)", async () => {
    const roads = makeLayer({ id: "l1", title: "Roads", sourceType: "upload", uploadId: "up1" });
    const rivers = makeLayer({ id: "l2", title: "Rivers" });
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [roads, rivers], total: 2 } },
      "DELETE /api/layers/l1": { status: 204 },
      "DELETE /api/layers/l2": { status: 204 },
    });
    renderAt("/layers", asAdmin(<LayersPage />));
    await tick("Roads");
    await tick("Rivers");
    await userEvent.click(within(bar()).getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "the files themselves are kept in Files › Uploads",
    );
    await confirm("Delete layers");
    await findToast("Deleted 2 layers.");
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
    roleId: "r-admin",
    roleName: "Admin",
    isAdmin: true,
    status: "active",
    hasPassword: true,
    invitePending: false,
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

describe("Users bulk actions", () => {
  it("never offers yourself, and disables the others", async () => {
    const me = makeUser({ id: ADMIN.id, name: "Me Myself" });
    const vera = makeUser({ id: "u3", name: "Vera Viewer", isAdmin: false });
    const { calls } = stubFetch({
      "GET /api/users": { body: { users: [me, vera] } },
      "GET /api/roles": { body: { roles: [] } },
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
