import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemPage, ItemRow, Layer } from "../api/types.ts";
import { makeLayer, renderAt, type StubRequest, stubFetch } from "../test/utils.tsx";
import { DataTab } from "./DataTab.tsx";

vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({ slug, highlight }: { slug: string; highlight?: number[] | null }) => (
    <div data-testid="layer-map">
      map {slug} {highlight ? `highlight ${highlight.join(",")}` : "no highlight"}
    </div>
  ),
}));

const layer = makeLayer({
  attributes: [
    { name: "name", type: "text" },
    { name: "gid", type: "integer" },
    { name: "open", type: "boolean" },
    { name: "tags", type: "jsonb" },
  ],
  effectiveFeatureId: "gid",
});
const ITEMS = `/api/layers/${layer.id}/items`;

const row = (gid: number, overrides: Partial<ItemRow> = {}): ItemRow => ({
  id: gid,
  properties: { name: `Place ${gid}`, gid, open: true, tags: { a: 1 } },
  geometryType: "Point",
  bbox: [gid, gid, gid, gid],
  ...overrides,
});

const page = (overrides: Partial<ItemPage> = {}): ItemPage => ({
  rows: [row(1), row(2)],
  next: "c-next",
  prev: null,
  estimatedCount: 1234,
  featureId: "gid",
  elapsedMs: 12,
  ...overrides,
});

const params = (request: StubRequest) => new URL(request.url, "http://localhost").searchParams;

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderTab(
  items: (request: StubRequest) => { status?: number; body?: unknown },
  options: { layer?: Layer; isAdmin?: boolean; routes?: Parameters<typeof stubFetch>[0] } = {},
) {
  const target = options.layer ?? layer;
  const stub = stubFetch({ [`GET /api/layers/${target.id}/items`]: items, ...options.routes });
  renderAt(
    `/layers/${target.id}/data`,
    <DataTab layer={target} isAdmin={options.isAdmin ?? true} />,
  );
  const itemCalls = () => stub.calls.filter((call) => call.path === ITEMS);
  return { ...stub, itemCalls };
}

describe("DataTab", () => {
  it("shows the rows with the feature id first, values and the features URL", async () => {
    const long = "x".repeat(200);
    const { itemCalls } = renderTab(() => ({
      body: page({
        rows: [
          row(1, { properties: { name: null, gid: 1, open: false, tags: { list: [1, 2, 3] } } }),
          row(2, { properties: { name: long, gid: 2, open: true, tags: null } }),
        ],
      }),
    }));
    const table = await screen.findByRole("table");
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent);
    expect(headers).toEqual(["Geometry", "gid", "name", "open", "tags"]);
    expect(params(itemCalls()[0] as StubRequest).get("limit")).toBe("50");

    const first = within(table).getAllByRole("row")[2] as HTMLElement;
    expect(within(first).getByText("null")).toHaveClass("text-gray-400");
    expect(within(first).getByText('{"list":[1,2,3]}')).toBeInTheDocument();
    const cut = within(table).getByTitle(long);
    expect(cut.textContent?.length).toBeLessThan(100);
    expect(cut.textContent?.endsWith("…")).toBe(true);

    expect(screen.getByText("About 1,234 rows")).toBeInTheDocument();
    expect(screen.getByLabelText("Features URL")).toHaveValue(
      `${window.location.origin}/ogc/collections/country-borders/items`,
    );
    expect(screen.getByText(/For QGIS and other OGC API Features clients/)).toBeInTheDocument();
    expect(screen.queryByText("Showing only the rows your role can read.")).toBeNull();
    // No filter offered on JSON.
    expect(screen.queryByLabelText("Filter tags")).toBeNull();
  });

  it("pages with the cursors", async () => {
    const { itemCalls } = renderTab((request) => {
      const cursor = params(request).get("cursor");
      if (cursor === "c-next") {
        return { body: page({ rows: [row(3)], next: null, prev: "c-prev" }) };
      }
      return { body: page() };
    });
    await screen.findByText("Place 1");
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    expect(screen.getByText(/Page 1/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Place 3")).toBeInTheDocument();
    expect(screen.getByText(/Page 2/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Previous" }));
    await waitFor(() =>
      expect(params(itemCalls().at(-1) as StubRequest).get("cursor")).toBe("c-prev"),
    );
  });

  it("filters after typing settles, shows chips and removes them", async () => {
    const { itemCalls } = renderTab(() => ({ body: page() }));
    await screen.findByText("Place 1");

    await userEvent.type(screen.getByLabelText("Filter name"), "Pla");
    await userEvent.selectOptions(screen.getByLabelText("Filter open"), "false");
    await waitFor(() => {
      const last = params(itemCalls().at(-1) as StubRequest);
      expect(last.get("contains.name")).toBe("Pla");
      expect(last.get("eq.open")).toBe("false");
    });
    // One request for the settled filters, not one per key.
    expect(itemCalls().filter((call) => params(call).has("contains.name"))).toHaveLength(1);
    const chips = screen.getByRole("list", { name: "Filters" });
    expect(within(chips).getByText("name contains “Pla”")).toBeInTheDocument();
    expect(within(chips).getByText("open = false")).toBeInTheDocument();
    // The estimate is for the whole table, so it is hidden while filtering.
    expect(screen.queryByText("About 1,234 rows")).toBeNull();

    await userEvent.selectOptions(screen.getByLabelText("Filter name: match"), "eq");
    await waitFor(() =>
      expect(params(itemCalls().at(-1) as StubRequest).get("eq.name")).toBe("Pla"),
    );

    await userEvent.click(screen.getByRole("button", { name: "Remove filter on name" }));
    await waitFor(() => {
      const last = params(itemCalls().at(-1) as StubRequest);
      expect(last.has("eq.name")).toBe(false);
      expect(last.get("eq.open")).toBe("false");
    });
    expect(screen.getByLabelText("Filter name")).toHaveValue("");
  });

  it("shows the server's 400 message inline", async () => {
    renderTab((request) =>
      params(request).has("eq.gid")
        ? {
            status: 400,
            body: { error: "invalid_query", message: "gid must be a number." },
          }
        : { body: page() },
    );
    await screen.findByText("Place 1");
    await userEvent.type(screen.getByLabelText("Filter gid"), "abc");
    expect(await screen.findByRole("alert")).toHaveTextContent("gid must be a number.");
  });

  it("counts the rows with the current filters on request", async () => {
    const { calls } = renderTab(() => ({ body: page() }), {
      routes: {
        [`GET ${ITEMS}/count`]: { body: { count: 42, elapsedMs: 15 } },
      },
    });
    await screen.findByText("Place 1");
    await userEvent.type(screen.getByLabelText("Filter name"), "P");
    await screen.findByText("name contains “P”");
    await userEvent.click(screen.getByRole("button", { name: "Count rows" }));
    expect(await screen.findByText("42 rows")).toBeInTheDocument();
    expect(screen.getByText("· 15 ms")).toBeInTheDocument();
    const count = calls.find((call) => call.path === `${ITEMS}/count`) as StubRequest;
    expect(params(count).get("contains.name")).toBe("P");
  });

  it("exports the rows with the current filters (D-097)", async () => {
    const { calls } = renderTab(() => ({ body: page() }), {
      routes: {
        [`POST /api/layers/${layer.id}/exports/estimate`]: {
          body: { estimated: 10, limit: 1000 },
        },
      },
    });
    await screen.findByText("Place 1");
    await userEvent.type(screen.getByLabelText("Filter name"), "Pla");
    await screen.findByText("name contains “Pla”");
    await userEvent.click(screen.getByRole("button", { name: "Export these rows" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByLabelText("Filter name")).toHaveValue("Pla");
    await waitFor(() =>
      expect(calls.find((call) => call.path.endsWith("/exports/estimate"))?.body).toMatchObject({
        filters: [{ attribute: "name", op: "contains", value: "Pla" }],
      }),
    );
  });

  it("has no export for a role that may not export", async () => {
    renderTab(() => ({ body: page() }), {
      layer: { ...layer, canExport: false },
      isAdmin: false,
    });
    await screen.findByText("Place 1");
    expect(screen.queryByRole("button", { name: "Export these rows" })).not.toBeInTheDocument();
  });

  it("highlights a row and zooms the preview to it", async () => {
    renderTab(() => ({ body: page() }));
    await screen.findByText("Place 1");
    expect(await screen.findByTestId("layer-map")).toHaveTextContent("no highlight");

    await userEvent.click(screen.getByRole("button", { name: "Zoom to row 2" }));
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 2,2,2,2");
    const rows = screen.getAllByRole("row");
    expect(rows.find((item) => item.getAttribute("aria-selected") === "true")).toHaveTextContent(
      "Place 2",
    );

    await userEvent.click(screen.getByText("Place 1"));
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 1,1,1,1");
  });

  it("notes a row rule for non-admins", async () => {
    renderTab(() => ({ body: page() }), {
      layer: { ...layer, access: "rows" },
      isAdmin: false,
    });
    expect(
      await screen.findByText("Showing only the rows your role can read."),
    ).toBeInTheDocument();
  });

  it("explains rows without an id, linking admins to the settings", async () => {
    renderTab(() => ({
      body: page({ featureId: null, rows: [row(1, { id: null }), row(2, { id: null })] }),
    }));
    await screen.findByText("Place 1");
    expect(screen.getByText(/Rows have no id: pick a feature id column in/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      `/layers/${layer.id}`,
    );
    // Without an id, the columns keep the attributes' order.
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["Geometry", "name", "gid", "open", "tags"]);
  });
});
