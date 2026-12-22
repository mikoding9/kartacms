import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Item, ItemPage, ItemRow, Layer } from "../api/types.ts";
import { makeLayer, renderAt, type StubRequest, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { DataTab, savedMessage } from "./DataTab.tsx";

vi.mock("../map/EditableMap.tsx", () => ({
  EditableMap: ({
    slug,
    highlight,
    tilesVersion,
    session,
  }: {
    slug: string;
    highlight?: { bbox: number[] | null; geometry: { type: string } | null } | null;
    tilesVersion?: number;
    session: {
      key: string;
      draw: boolean;
      geometry: unknown;
      onChange: (geometry: unknown) => void;
    } | null;
  }) => (
    <div>
      <div data-testid="layer-map">
        map {slug}{" "}
        {highlight
          ? `highlight ${highlight.bbox?.join(",")}${highlight.geometry ? ` geometry ${highlight.geometry.type}` : ""}`
          : "no highlight"}
      </div>
      <div data-testid="tiles">tiles {tilesVersion}</div>
      {session && (
        <div data-testid="session">
          session {session.key} {session.draw ? "draw" : "reshape"}
          <button type="button" onClick={() => session.onChange(MOVED)}>
            Fake draw
          </button>
        </div>
      )}
    </div>
  ),
}));

const MOVED = { type: "Point", coordinates: [9, 9] };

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

const item = (gid: number, overrides: Partial<Item> = {}): Item => ({
  id: gid,
  properties: { name: `Place ${gid}`, gid, open: true, tags: { a: 1 } },
  geometry: { type: "Point", coordinates: [gid, gid] },
  etag: `etag-${gid}`,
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
    expect(within(first).getByText("null")).toHaveClass("text-neutral-400");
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
    await chooseOption(screen.getByLabelText("Filter open"), "false");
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

    await chooseOption(screen.getByLabelText("Filter name: match"), "equals");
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

  it("highlights a row and zooms the preview to it, then draws its geometry", async () => {
    renderTab(() => ({ body: page() }), {
      routes: {
        [`GET ${ITEMS}/2`]: { body: { item: item(2) } },
        [`GET ${ITEMS}/1`]: { status: 404, body: { error: "item_not_found", message: "No." } },
      },
    });
    await screen.findByText("Place 1");
    expect(await screen.findByTestId("layer-map")).toHaveTextContent("no highlight");

    await userEvent.click(screen.getByRole("button", { name: "Zoom to row 2" }));
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 2,2,2,2");
    expect(await screen.findByText(/highlight 2,2,2,2 geometry Point/)).toBeInTheDocument();
    const rows = screen.getAllByRole("row");
    expect(rows.find((item) => item.getAttribute("aria-selected") === "true")).toHaveTextContent(
      "Place 2",
    );

    // The box stays when the geometry cannot be loaded.
    await userEvent.click(screen.getByText("Place 1"));
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 1,1,1,1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId("layer-map")).not.toHaveTextContent("geometry");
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

  describe("editing (D-125, D-129)", () => {
    const editable = {
      ...layer,
      sourceType: "upload" as const,
      sourceSchema: "karta_data",
      geometryType: "MultiPoint",
      canEdit: true,
      editBlock: null,
    };

    it("has no edit controls for a role that may not edit", async () => {
      renderTab(() => ({ body: page() }), {
        layer: { ...editable, canEdit: false },
        isAdmin: false,
      });
      await screen.findByText("Place 1");
      expect(screen.queryByRole("button", { name: "Edit row 1" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Add feature" })).toBeNull();
    });

    it("says editing waits while the data is being replaced", async () => {
      renderTab(() => ({ body: page() }), {
        layer: { ...editable, canEdit: false, editBlock: "replace_active" },
      });
      await screen.findByText("Place 1");
      expect(
        screen.getByText("The layer's data is being replaced. Editing is back once that finishes."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Edit row 1" })).toBeNull();
    });

    it("does not tell a non-admin about a replace", async () => {
      renderTab(() => ({ body: page() }), {
        layer: { ...editable, canEdit: false, editBlock: "replace_active" },
        isAdmin: false,
      });
      await screen.findByText("Place 1");
      expect(screen.queryByText(/is being replaced/)).toBeNull();
    });

    it("edits a row: form and map, PATCH with If-Match, then reloads rows and tiles", async () => {
      let revision = 3;
      const { calls, fetchMock } = renderTab(() => ({ body: page() }), {
        layer: editable,
        routes: {
          [`GET ${ITEMS}/2`]: () => ({ body: { item: item(2) } }),
          [`PATCH ${ITEMS}/2`]: () => {
            revision += 1;
            return {
              body: {
                item: item(2, { geometry: MOVED as Item["geometry"], etag: "etag-2b" }),
                revision,
              },
            };
          },
          [`GET /api/layers/${layer.id}`]: { body: { layer: editable } },
        },
      });
      await screen.findByText("Place 1");
      await userEvent.click(screen.getByRole("button", { name: "Edit row 2" }));
      const form = await screen.findByRole("form", { name: "Feature 2" });
      expect(screen.getByTestId("session")).toHaveTextContent("session item:2:etag-2:");
      expect(screen.getByTestId("session")).toHaveTextContent("reshape");

      await userEvent.click(screen.getByRole("button", { name: "Fake draw" }));
      expect(within(form).getByText("Geometry changed")).toBeInTheDocument();
      const before = calls.filter((call) => call.path === ITEMS).length;
      await userEvent.click(within(form).getByRole("button", { name: "Save" }));

      expect(await screen.findByText("Saved.")).toBeInTheDocument();
      const patch = calls.find((call) => call.method === "PATCH") as StubRequest;
      expect(patch.body).toEqual({ geometry: MOVED });
      const patchIndex = calls.indexOf(patch);
      const init = fetchMock.mock.calls[patchIndex]?.[1] as RequestInit;
      expect((init.headers as Record<string, string>)["If-Match"]).toBe('"etag-2"');
      expect(screen.queryByRole("form")).toBeNull();
      expect(screen.queryByTestId("session")).toBeNull();
      expect(screen.getByTestId("tiles")).toHaveTextContent("tiles 1");
      await waitFor(() =>
        expect(calls.filter((call) => call.path === ITEMS).length).toBeGreaterThan(before),
      );
      // The saved feature stays selected, with its new geometry.
      expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 9,9,9,9 geometry Point");
    });

    it("adds a feature: drawing starts at once, POST with the geometry", async () => {
      const { calls } = renderTab(() => ({ body: page() }), {
        layer: { ...editable, mode: "cached" },
        routes: {
          [`POST ${ITEMS}`]: {
            status: 201,
            body: { item: item(3, { geometry: MOVED as Item["geometry"] }), revision: 4 },
          },
          [`GET /api/layers/${layer.id}`]: { body: { layer: editable } },
        },
      });
      await screen.findByText("Place 1");
      await userEvent.click(screen.getByRole("button", { name: "Add feature" }));
      expect(screen.getByRole("form", { name: "New feature" })).toBeInTheDocument();
      expect(screen.getByTestId("session")).toHaveTextContent("draw");
      await userEvent.click(screen.getByRole("button", { name: "Fake draw" }));
      await userEvent.type(screen.getByLabelText("name text"), "Place 3");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(
        await screen.findByText("Saved. Map tiles update on the next load."),
      ).toBeInTheDocument();
      expect(calls.find((call) => call.method === "POST")?.body).toEqual({
        properties: { name: "Place 3" },
        geometry: MOVED,
      });
    });

    it("cancels without a request", async () => {
      const { calls } = renderTab(() => ({ body: page() }), {
        layer: editable,
        routes: { [`GET ${ITEMS}/1`]: { body: { item: item(1) } } },
      });
      await screen.findByText("Place 1");
      await userEvent.click(screen.getByRole("button", { name: "Edit row 1" }));
      await screen.findByRole("form", { name: "Feature 1" });
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("form")).toBeNull();
      expect(calls.some((call) => call.method !== "GET")).toBe(false);
    });

    it("loads their version after a conflict", async () => {
      const theirs = item(1, {
        etag: "etag-1b",
        properties: { name: "Theirs", gid: 1, open: false, tags: null },
      });
      renderTab(() => ({ body: page() }), {
        layer: editable,
        routes: {
          [`GET ${ITEMS}/1`]: { body: { item: item(1) } },
          [`PATCH ${ITEMS}/1`]: {
            status: 412,
            body: {
              error: "edit_conflict",
              message: "Someone changed this feature since you opened it.",
              current: theirs,
            },
          },
        },
      });
      await screen.findByText("Place 1");
      await userEvent.click(screen.getByRole("button", { name: "Edit row 1" }));
      await screen.findByRole("form", { name: "Feature 1" });
      await userEvent.type(screen.getByLabelText("name text"), "!");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await userEvent.click(await screen.findByRole("button", { name: "Load their version" }));
      expect(screen.getByLabelText("name text")).toHaveValue("Theirs");
      expect(screen.getByTestId("session")).toHaveTextContent("session item:1:etag-1b:");
    });

    it("words the saved note by the layer's mode", () => {
      expect(savedMessage("update", "live")).toBe("Saved.");
      expect(savedMessage("insert", "cached")).toBe("Saved. Map tiles update on the next load.");
      expect(savedMessage("update", "published")).toBe(
        "Saved. The published tiles update after the rebuild finishes.",
      );
      expect(savedMessage("delete", "live")).toBe("Deleted.");
    });
  });
});
