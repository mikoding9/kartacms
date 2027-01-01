import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportJson } from "../api/types.ts";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { exportsRefreshInterval } from "./formats.ts";
import { MyExportsPage } from "./MyExportsPage.tsx";

const user = vi.hoisted(() => ({ canAdminister: false }));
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
  user.canAdminister = false;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeExport(overrides: Partial<ExportJson> = {}): ExportJson {
  return {
    id: "e1",
    jobId: null,
    layer: { id: "l1", slug: "roads", title: "Roads" },
    format: "gpkg",
    crs: "EPSG:4326",
    filters: null,
    filtersText: null,
    attributes: null,
    filename: "roads-20261221.gpkg",
    size: 2048,
    featureCount: 1234,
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

const row = (name: string) => screen.getByRole("row", { name });

describe("exportsRefreshInterval", () => {
  it("polls only while an export is unfinished", () => {
    expect(exportsRefreshInterval(undefined)).toBe(0);
    expect(exportsRefreshInterval({ exports: [makeExport()] })).toBe(0);
    expect(exportsRefreshInterval({ exports: [makeExport({ status: "running" })] })).toBe(2000);
    expect(exportsRefreshInterval({ exports: [makeExport({ status: "queued" })] })).toBe(2000);
  });
});

describe("MyExportsPage", () => {
  it("is the Exports tab of Files for admins, with no tab row for others (D-141)", async () => {
    stubFetch({ "GET /api/exports": { body: { exports: [] } } });
    const { unmount } = renderAt("/files/exports", <MyExportsPage />);
    expect(await screen.findByRole("heading", { name: "Files", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Files sections" })).toBeNull();
    unmount();
    user.canAdminister = true;
    renderAt("/files/exports", <MyExportsPage />);
    const tabs = await screen.findByRole("navigation", { name: "Files sections" });
    expect(
      within(tabs)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Uploads", "Exports"]);
    expect(within(tabs).getByRole("link", { name: "Exports" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(tabs).getByRole("link", { name: "Uploads" })).toHaveAttribute(
      "href",
      "/files/uploads",
    );
  });

  it("shows each state: done, running, failed, stale, deleted layer", async () => {
    stubFetch({
      "GET /api/exports": {
        body: {
          exports: [
            makeExport({ stale: true, filtersText: "name contains “a”", attributes: ["id"] }),
            makeExport({
              id: "e2",
              filename: "roads-run.fgb",
              format: "flatgeobuf",
              crs: "EPSG:25832",
              status: "running",
              progress: 0.4,
              size: null,
              featureCount: null,
              downloadable: false,
            }),
            makeExport({
              id: "e3",
              filename: "gone.kml",
              format: "kml",
              layer: null,
              status: "failed",
              error: "ogr2ogr failed\nmore",
              downloadable: false,
            }),
          ],
        },
      },
    });
    renderAt("/files/exports", <MyExportsPage />);
    await screen.findByRole("table", { name: "Exports" });

    const done = within(row("roads-20261221.gpkg"));
    expect(done.getByRole("link", { name: "Roads" })).toHaveAttribute("href", "/layers/l1");
    expect(done.getByText("GeoPackage")).toBeInTheDocument();
    expect(done.getByText("WGS84")).toBeInTheDocument();
    expect(done.getByText("name contains “a”")).toBeInTheDocument();
    expect(done.getByText("Data changed since")).toBeInTheDocument();
    expect(done.getByText("Succeeded")).toBeInTheDocument();
    expect(done.getByText("1,234 features")).toBeInTheDocument();
    expect(done.getByRole("link", { name: "Download roads-20261221.gpkg" })).toHaveAttribute(
      "href",
      "/api/exports/e1/download",
    );
    expect(done.queryByRole("button", { name: /Cancel/ })).not.toBeInTheDocument();

    const running = within(row("roads-run.fgb"));
    expect(running.getByText("FlatGeobuf")).toBeInTheDocument();
    expect(running.getByText("EPSG:25832")).toBeInTheDocument();
    expect(running.getByRole("progressbar", { name: "Export progress" })).toBeInTheDocument();
    expect(running.queryByRole("link", { name: /Download/ })).not.toBeInTheDocument();
    expect(running.getByRole("button", { name: "Cancel roads-run.fgb" })).toBeInTheDocument();

    const failed = within(row("gone.kml"));
    expect(failed.getByText("Deleted, or closed to you")).toBeInTheDocument();
    expect(failed.getByText("Failed")).toBeInTheDocument();
    expect(failed.getByText("ogr2ogr failed")).toBeInTheDocument();

    // Everyone's exports are for admins only.
    expect(screen.queryByRole("checkbox", { name: "Everyone" })).not.toBeInTheDocument();
  });

  it("says when there are none", async () => {
    stubFetch({ "GET /api/exports": { body: { exports: [] } } });
    renderAt("/files/exports", <MyExportsPage />);
    expect(await screen.findByText("No exports yet")).toBeInTheDocument();
  });

  it("polls while an export runs and stops once none is unfinished", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let calls = 0;
    stubFetch({
      "GET /api/exports": () => {
        calls += 1;
        return {
          body: { exports: [makeExport({ status: calls < 2 ? "running" : "succeeded" })] },
        };
      },
    });
    renderAt("/files/exports", <MyExportsPage />);
    await screen.findByText("Running");
    await act(() => vi.advanceTimersByTimeAsync(2100));
    expect(await screen.findByText("Succeeded")).toBeInTheDocument();
    const after = calls;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(calls).toBe(after);
  });

  it("says why a finished export has no Download, one line per reason", async () => {
    const reasons = {
      expired: "No download: it has expired. Export the layer again.",
      requester_gone: "No download: the person who asked for it was deleted.",
      layer_unavailable: "No download: the layer is deleted, or closed to you.",
      not_allowed: "No download: you may no longer export this layer.",
      access_changed:
        "No download: your access to this layer changed after the export was made. Export it again.",
    } as const;
    const codes = Object.keys(reasons) as (keyof typeof reasons)[];
    stubFetch({
      "GET /api/exports": {
        body: {
          exports: [
            makeExport(),
            ...codes.map((code) =>
              makeExport({
                id: code,
                filename: `${code}.gpkg`,
                downloadable: false,
                downloadBlocked: code,
              }),
            ),
          ],
        },
      },
    });
    renderAt("/files/exports", <MyExportsPage />);
    await screen.findByRole("table", { name: "Exports" });
    for (const code of codes) {
      const cells = within(row(`${code}.gpkg`));
      expect(cells.getByText("Succeeded")).toBeInTheDocument();
      // Under the layer, where there is room: the Status column is narrow.
      const [layerCell, , , statusCell] = cells.getAllByRole("cell").slice(1);
      expect(layerCell).toHaveTextContent(reasons[code]);
      expect(statusCell).toHaveTextContent(/^Succeeded$/);
      expect(cells.queryByRole("link", { name: /Download/ })).not.toBeInTheDocument();
    }
    expect(within(row("roads-20261221.gpkg")).queryByText(/No download/)).not.toBeInTheDocument();
  });

  it("says once that the layer is gone, by the reason", async () => {
    stubFetch({
      "GET /api/exports": {
        body: {
          exports: [
            makeExport({ layer: null, downloadable: false, downloadBlocked: "layer_unavailable" }),
          ],
        },
      },
    });
    renderAt("/files/exports", <MyExportsPage />);
    await screen.findByRole("table", { name: "Exports" });
    expect(screen.getAllByText(/deleted, or closed to you/i)).toHaveLength(1);
  });

  it("cancels an unfinished export", async () => {
    let cancelled = false;
    const { calls } = stubFetch({
      "GET /api/exports": () => ({
        body: {
          exports: [
            makeExport({
              status: cancelled ? "cancelled" : "queued",
              downloadable: false,
            }),
          ],
        },
      }),
      "POST /api/exports/e1/cancel": () => {
        cancelled = true;
        return { body: { export: makeExport({ status: "cancelled" }) } };
      },
    });
    renderAt("/files/exports", <MyExportsPage />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Cancel roads-20261221.gpkg" }),
    );
    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
    expect(calls.some((call) => call.path === "/api/exports/e1/cancel")).toBe(true);
  });

  it("deletes after confirmation", async () => {
    let deleted = false;
    const { calls } = stubFetch({
      "GET /api/exports": () => ({ body: { exports: deleted ? [] : [makeExport()] } }),
      "DELETE /api/exports/e1": () => {
        deleted = true;
        return { status: 204 };
      },
    });
    renderAt("/files/exports", <MyExportsPage />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Delete roads-20261221.gpkg" }),
    );
    const confirm = within(await screen.findByRole("alertdialog"));
    expect(confirm.getByText(/can no longer be downloaded/)).toBeInTheDocument();
    await userEvent.click(confirm.getByRole("button", { name: "Delete export" }));
    expect(await screen.findByText("No exports yet")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  it("lets admins see everyone's exports, with who asked", async () => {
    user.canAdminister = true;
    const { calls } = stubFetch({
      "GET /api/exports": (request) =>
        request.url.includes("all=true")
          ? {
              body: {
                exports: [
                  makeExport({
                    id: "e9",
                    filename: "other.csv",
                    requestedBy: { id: "u2", name: "Bo" },
                  }),
                ],
              },
            }
          : { body: { exports: [makeExport()] } },
    });
    renderAt("/files/exports", <MyExportsPage />);
    await screen.findByRole("row", { name: "roads-20261221.gpkg" });
    expect(screen.queryByRole("columnheader", { name: "Requested by" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Everyone" }));
    await waitFor(() => expect(screen.getByRole("row", { name: "other.csv" })).toBeInTheDocument());
    expect(screen.getByRole("columnheader", { name: "Requested by" })).toBeInTheDocument();
    expect(within(row("other.csv")).getByText("Bo")).toBeInTheDocument();
    expect(
      calls.some((call) => call.url === "/api/exports?limit=50&offset=0&sort=-created&all=true"),
    ).toBe(true);
  });
});
