import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExportEstimate, ExportJson } from "../api/types.ts";
import type { Filters } from "../layers/filters.ts";
import {
  makeLayer,
  renderAt,
  type StubRequest,
  type StubRoutes,
  stubFetch,
} from "../test/utils.tsx";
import { ExportDialog } from "./ExportDialog.tsx";

vi.mock("./BoxMap.tsx", () => ({
  BoxMap: ({ box }: { box: number[] | null }) => (
    <div data-testid="box-map">{box ? box.join(",") : "no box"}</div>
  ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const layer = makeLayer({
  srid: 25832,
  geometryColumn: "geom",
  effectiveFeatureId: "gid",
  attributes: [
    { name: "gid", type: "integer" },
    { name: "name", type: "text" },
    { name: "population_total", type: "integer" },
    { name: "geom", type: "geometry" },
  ],
});
const BERG: Filters = {
  match: "all",
  chips: [{ id: "f1", attr: "name", op: "contains", value: "berg" }],
};
const BASE = `/api/layers/${layer.id}/exports`;

const created: ExportJson = {
  id: "e1",
  jobId: null,
  layer: { id: layer.id, slug: layer.slug, title: layer.title },
  format: "gpkg",
  crs: "EPSG:4326",
  filters: null,
  filtersText: null,
  attributes: null,
  filename: "country-borders-20261221.gpkg",
  size: null,
  featureCount: null,
  status: "queued",
  progress: 0,
  error: null,
  jobId: null,
  requestedBy: null,
  createdAt: "2026-12-21T10:00:00Z",
  expiresAt: "2026-12-28T10:00:00Z",
  stale: false,
  downloadable: false,
  downloadBlocked: null,
};

function renderDialog(
  options: {
    estimate?: (request: StubRequest) => ExportEstimate;
    routes?: StubRoutes;
    filters?: Filters;
  } = {},
) {
  const onOpenChange = vi.fn();
  const stub = stubFetch({
    [`POST ${BASE}/estimate`]: (request) => ({
      body: options.estimate?.(request) ?? { estimated: 1234, limit: 1_000_000 },
    }),
    [`POST ${BASE}`]: { status: 202, body: { export: created } },
    "GET /api/exports": { body: { exports: [] } },
    ...options.routes,
  });
  renderAt(
    `/layers/${layer.id}`,
    <ExportDialog
      layer={layer}
      open
      onOpenChange={onOpenChange}
      {...(options.filters ? { initialFilters: options.filters } : {})}
    />,
  );
  const sent = () => stub.calls.filter((call) => call.method === "POST" && call.path === BASE);
  const estimates = () => stub.calls.filter((call) => call.path === `${BASE}/estimate`);
  return { ...stub, onOpenChange, sent, estimates };
}

const dialog = async () => within(await screen.findByRole("dialog"));
const exportButton = (d: ReturnType<typeof within>) => d.getByRole("button", { name: "Export" });

describe("ExportDialog", () => {
  it("defaults to GeoPackage in WGS84, estimates, exports and says where to find it", async () => {
    const { sent, onOpenChange } = renderDialog();
    const d = await dialog();
    expect(d.getByRole("radio", { name: /GeoPackage/ })).toBeChecked();
    expect(d.getByRole("radio", { name: /Whole layer/ })).toBeChecked();
    expect(await d.findByText("About 1,234 features")).toBeInTheDocument();
    expect(d.getByText("Limit 1,000,000 features.")).toBeInTheDocument();

    await userEvent.click(exportButton(d));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]?.body).toEqual({ format: "gpkg", crs: "EPSG:4326" });
    const toast = await screen.findByText(/Export started/);
    expect(within(toast).getByRole("link", { name: "Files" })).toHaveAttribute(
      "href",
      "/files/exports",
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("offers WGS84, Web Mercator, the layer's own and another code", async () => {
    const { sent } = renderDialog();
    const d = await dialog();
    const system = d.getByRole("combobox", { name: "Coordinate system" });
    await userEvent.click(system);
    expect(
      within(await screen.findByRole("listbox"))
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([
      "WGS84 (EPSG:4326)",
      "Web Mercator (EPSG:3857)",
      "The layer's own (EPSG:25832)",
      "Other EPSG code…",
    ]);
    await userEvent.click(screen.getByRole("option", { name: "Other EPSG code…" }));
    expect(exportButton(d)).toBeDisabled();
    expect(d.getByText("Enter an EPSG code, e.g. 25832.")).toBeInTheDocument();
    await userEvent.type(d.getByRole("textbox", { name: "EPSG code" }), "31467");
    expect(exportButton(d)).toBeEnabled();
    await userEvent.click(exportButton(d));
    await waitFor(() => expect(sent()[0]?.body).toEqual({ format: "gpkg", crs: "EPSG:31467" }));
  });

  it("fixes GeoJSON and KML to WGS84 and sends no system", async () => {
    const { sent } = renderDialog();
    const d = await dialog();
    await userEvent.click(d.getByRole("radio", { name: /KML/ }));
    const system = d.getByRole("combobox", { name: "Coordinate system" });
    expect(system).toBeDisabled();
    expect(system).toHaveTextContent("WGS84 (EPSG:4326)");
    expect(d.getByText("GeoJSON and KML are always WGS84.")).toBeInTheDocument();
    await userEvent.click(exportButton(d));
    await waitFor(() => expect(sent()[0]?.body).toEqual({ format: "kml" }));
  });

  it("warns which attribute names a Shapefile cuts", async () => {
    renderDialog();
    const d = await dialog();
    expect(d.queryByText(/Shapefile cuts/)).not.toBeInTheDocument();
    await userEvent.click(d.getByRole("radio", { name: /Shapefile/ }));
    const warning = d.getByText(/Shapefile cuts attribute names to 10 characters/);
    expect(warning).toHaveTextContent("population_total");
    expect(warning).not.toHaveTextContent("name,");
    // Leaving the attribute out removes the warning.
    await userEvent.click(d.getByRole("checkbox", { name: /population_total/ }));
    expect(d.queryByText(/Shapefile cuts/)).not.toBeInTheDocument();
  });

  it("keeps the feature id and sends the chosen attributes, area and filters", async () => {
    const { sent, estimates } = renderDialog({
      filters: BERG,
    });
    const d = await dialog();
    const id = d.getByRole("checkbox", { name: /gid/ });
    expect(id).toBeChecked();
    // Base UI's checkbox is a span: disabled shows as aria-disabled.
    expect(id).toHaveAttribute("aria-disabled", "true");
    expect(d.queryByRole("checkbox", { name: /geom/ })).not.toBeInTheDocument();
    await userEvent.click(d.getByRole("checkbox", { name: /population_total/ }));

    await userEvent.click(d.getByRole("radio", { name: /A box/ }));
    for (const [edge, value] of [
      ["West", "5"],
      ["South", "45"],
      ["East", "10"],
      ["North", "50"],
    ] as const) {
      const input = d.getByRole("textbox", { name: edge });
      await userEvent.clear(input);
      await userEvent.type(input, value);
    }
    expect(await d.findByTestId("box-map")).toHaveTextContent("5,45,10,50");
    expect(d.getByRole("textbox", { name: "Filter name" })).toHaveValue("berg");

    await waitFor(() =>
      expect(estimates().at(-1)?.body).toEqual({
        format: "gpkg",
        area: { bbox: [5, 45, 10, 50] },
        filter: { attr: "name", op: "contains", value: "berg" },
      }),
    );
    await userEvent.click(exportButton(d));
    await waitFor(() =>
      expect(sent()[0]?.body).toEqual({
        format: "gpkg",
        crs: "EPSG:4326",
        area: { bbox: [5, 45, 10, 50] },
        filter: { attr: "name", op: "contains", value: "berg" },
        attributes: ["gid", "name"],
      }),
    );
  });

  it("refuses a box that is the wrong way round", async () => {
    renderDialog();
    const d = await dialog();
    await userEvent.click(d.getByRole("radio", { name: /A box/ }));
    const west = d.getByRole("textbox", { name: "West" });
    await userEvent.clear(west);
    await userEvent.type(west, "200");
    expect(d.getByText("West and east are -180 to 180.")).toBeInTheDocument();
    expect(exportButton(d)).toBeDisabled();
  });

  it("adds and removes filters", async () => {
    const { sent } = renderDialog();
    const d = await dialog();
    expect(d.getByText("All rows.")).toBeInTheDocument();
    await userEvent.click(d.getByRole("button", { name: "Add filter" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "population_total" }));
    await userEvent.type(d.getByRole("textbox", { name: "Filter population_total" }), "7");
    await userEvent.click(exportButton(d));
    await waitFor(() =>
      expect(sent()[0]?.body).toMatchObject({
        filter: { attr: "population_total", op: "eq", value: 7 },
      }),
    );
    await userEvent.click(d.getByRole("button", { name: "Remove filter on population_total" }));
    expect(d.getByText("All rows.")).toBeInTheDocument();
  });

  it("combines chips with Match any, and does not export while one is wrong (D-163)", async () => {
    const { sent } = renderDialog({
      filters: {
        match: "any",
        chips: [...BERG.chips, { id: "f2", attr: "population_total", op: "gt", value: "abc" }],
      },
    });
    const d = await dialog();
    expect(d.getByText("Value must be a number.")).toBeInTheDocument();
    expect(d.getByText("Correct or remove the marked filter.")).toBeInTheDocument();
    expect(exportButton(d)).toBeDisabled();
    const value = d.getByRole("textbox", { name: "Filter population_total" });
    await userEvent.clear(value);
    await userEvent.type(value, "1000");
    expect(d.getByRole("combobox", { name: "How filters combine" })).toHaveTextContent("Match any");
    await userEvent.click(exportButton(d));
    await waitFor(() =>
      expect(sent()[0]?.body).toMatchObject({
        filter: {
          any: [
            { attr: "name", op: "contains", value: "berg" },
            { attr: "population_total", op: "gt", value: 1000 },
          ],
        },
      }),
    );
  });

  it("disables Export above the limit, until an exact count is under it", async () => {
    renderDialog({
      estimate: (request) =>
        request.url.includes("exact=true")
          ? { estimated: 1500, exact: 900, limit: 1000 }
          : { estimated: 1500, limit: 1000 },
    });
    const d = await dialog();
    expect(await d.findByText("About 1,500 features")).toBeInTheDocument();
    expect(
      d.getByText("More than the limit of 1,000 features. Narrow the area or the filters."),
    ).toBeInTheDocument();
    expect(exportButton(d)).toBeDisabled();
    await userEvent.click(d.getByRole("button", { name: "Count exactly" }));
    expect(await d.findByText("900 features")).toBeInTheDocument();
    expect(exportButton(d)).toBeEnabled();
  });

  it("has no estimate for someone under a row rule, and still counts exactly (D-223)", async () => {
    renderDialog({
      estimate: (request) =>
        request.url.includes("exact=true")
          ? { estimated: null, exact: 900, limit: 1000 }
          : { estimated: null, limit: 1000 },
    });
    const d = await dialog();
    expect(await d.findByText("Feature count not known.")).toBeInTheDocument();
    expect(exportButton(d)).toBeEnabled();
    await userEvent.click(d.getByRole("button", { name: "Count exactly" }));
    expect(await d.findByText("900 features")).toBeInTheDocument();
  });

  it("explains a refusal", async () => {
    renderDialog({
      routes: {
        [`POST ${BASE}`]: {
          status: 409,
          body: { error: "too_many_exports", message: "Too many." },
        },
      },
    });
    const d = await dialog();
    await userEvent.click(exportButton(d));
    expect(await d.findByText(/You have 3 exports still running/)).toBeInTheDocument();
  });
});

describe("ExportDialog with field settings (D-158)", () => {
  it("shows labels with their columns, and sends the columns", async () => {
    const { calls } = stubFetch({
      [`POST ${BASE}/estimate`]: { body: { estimated: 10, limit: 1000 } },
      [`POST ${BASE}`]: { status: 202, body: { export: created } },
    });
    renderAt(
      "/",
      <ExportDialog
        layer={{ ...layer, fields: [{ name: "name", label: "Place name" }] }}
        open
        onOpenChange={() => {}}
        initialFilters={BERG}
      />,
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("textbox", { name: "Filter Place name" })).toHaveValue("berg");
    expect(dialog.getByRole("checkbox", { name: "Place name (name)" })).toBeChecked();
    await userEvent.click(dialog.getByRole("checkbox", { name: "population_total" }));
    await userEvent.click(dialog.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(calls.some((call) => call.path === BASE)).toBe(true));
    expect(calls.find((call) => call.path === BASE)?.body).toMatchObject({
      attributes: ["gid", "name"],
    });
  });
});
