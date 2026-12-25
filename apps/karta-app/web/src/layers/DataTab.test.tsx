import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import useSWR from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CurrentUser, Item, ItemPage, ItemRow, Layer } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, EDITOR, makeLayer, renderAt, type StubRequest, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { DataTab, readOnlyReason, savedMessage } from "./DataTab.tsx";
import {
  resetFieldChangesForTests,
  useFollowFieldChanges,
  useStartFieldChange,
} from "./fieldChanges.ts";

vi.mock("../map/EditableMap.tsx", () => ({
  EditableMap: ({
    slug,
    highlight,
    hover,
    tilesVersion,
    session,
    onFeatureClick,
    onViewChange,
  }: {
    slug: string;
    hover?: number[] | null;
    onFeatureClick?: (feature: {
      id: number | undefined;
      properties: Record<string, unknown>;
    }) => void;
    onViewChange?: (bbox: number[]) => void;
    highlight?: { bbox: number[] | null; geometry: { type: string } | null } | null;
    tilesVersion?: number;
    session: {
      key: string;
      draw: boolean;
      geometry: unknown;
      onChange: (geometry: unknown, changed: boolean) => void;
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
      <div data-testid="hover">{hover ? `hover ${hover.join(",")}` : "no hover"}</div>
      <button type="button" onClick={() => onFeatureClick?.({ id: 7, properties: {} })}>
        Fake map click
      </button>
      <button type="button" onClick={() => onViewChange?.([13.123456789, 52, 13.5, 52.5])}>
        Fake map move
      </button>
      {session && (
        <div data-testid="session">
          session {session.key} {session.draw ? "draw" : "reshape"}
          <button type="button" onClick={() => session.onChange(MOVED, true)}>
            Fake draw
          </button>
          <button type="button" onClick={() => session.onChange(session.geometry, false)}>
            Fake undo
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
  editable: true,
  ...overrides,
});

const page = (overrides: Partial<ItemPage> = {}): ItemPage => ({
  rows: [row(1), row(2)],
  next: "c-next",
  prev: null,
  estimatedCount: 1234,
  featureId: "gid",
  sorting: { columns: ["gid", "name", "open"], limited: null },
  elapsedMs: 12,
  ...overrides,
});

const item = (gid: number, overrides: Partial<Item> = {}): Item => ({
  id: gid,
  properties: { name: `Place ${gid}`, gid, open: true, tags: { a: 1 } },
  geometry: { type: "Point", coordinates: [gid, gid] },
  etag: `etag-${gid}`,
  editable: true,
  ...overrides,
});

const params = (request: StubRequest) => new URL(request.url, "http://localhost").searchParams;

/** The rule a request filters by; null without one. */
const ruleOf = (request: StubRequest | undefined) => {
  const query = params(request as StubRequest);
  const filter = query.get("filter");
  expect(query.get("filter-lang")).toBe(filter === null ? null : "rule");
  return filter === null ? null : JSON.parse(filter);
};

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const TABLE_EDITING = {
  problems: [],
  tableReplaced: false,
  fields: [],
  shape: { editable: true, reason: null },
  triggers: [],
  sharedLogin: false,
  grants: { table: "", columns: "" },
  teams: [],
  unlockedAt: null,
  unlockedBy: null,
  fingerprint: "f",
};

function renderTab(
  items: (request: StubRequest) => { status?: number; body?: unknown },
  options: {
    layer?: Layer;
    canAdminister?: boolean;
    user?: CurrentUser;
    routes?: Parameters<typeof stubFetch>[0];
  } = {},
) {
  const target = options.layer ?? layer;
  const stub = stubFetch({
    [`GET /api/layers/${target.id}/items`]: items,
    // The sections under the rows (D-198); the tests of each are its own.
    [`GET /api/layers/${target.id}/editing`]: {
      body: { editing: { ...TABLE_EDITING, state: target.editBlock ?? "unlocked" } },
    },
    [`GET /api/layers/${target.id}/edits`]: { body: { edits: [], next: null } },
    ...options.routes,
  });
  renderAt(
    `/layers/${target.id}/data`,
    <CurrentUserProvider user={options.user ?? ((options.canAdminister ?? true) ? ADMIN : EDITOR)}>
      <DataTab layer={target} canManage={options.canAdminister ?? true} />
    </CurrentUserProvider>,
  );
  const itemCalls = () => stub.calls.filter((call) => call.path === ITEMS);
  return { ...stub, itemCalls };
}

async function addFilter(name: string) {
  await userEvent.click(screen.getByRole("button", { name: "Add filter" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
}

async function editRow(gid: number) {
  await userEvent.click(screen.getByText(`Place ${gid}`));
  await userEvent.click(await screen.findByRole("button", { name: `Edit feature ${gid}` }));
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
    const table = await screen.findByRole("grid", { name: "Rows" });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent);
    expect(headers).toEqual(["Geometry", "gid", "name", "open", "tags"]);
    expect(params(itemCalls()[0] as StubRequest).get("limit")).toBe("50");

    const first = within(table).getAllByRole("row")[1] as HTMLElement;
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
    expect(screen.queryByText("Showing only the rows your teams can read.")).toBeNull();
    // Long decimals are shortened, with the full value on hover (D-153).
    // JSON can only be tested for being empty.
    await addFilter("tags");
    expect(screen.getByLabelText("Filter tags: match")).toHaveFocus();
    await userEvent.click(screen.getByLabelText("Filter tags: match"));
    const options = within(await screen.findByRole("listbox")).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["is empty", "is not empty"]);
  });

  it("loads more rows with the cursor, and says when all are loaded", async () => {
    const { itemCalls } = renderTab((request) => {
      const cursor = params(request).get("cursor");
      if (cursor === "c-next")
        return { body: page({ rows: [row(3)], next: null, prev: "c-prev" }) };
      return { body: page() };
    });
    await screen.findByText("Place 1");
    expect(screen.getByText(/^2 rows loaded/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Load more rows" }));
    expect(await screen.findByText("Place 3")).toBeInTheDocument();
    // The earlier rows stay: the table grows.
    expect(screen.getByText("Place 1")).toBeInTheDocument();
    expect(screen.getByText(/^3 rows loaded/)).toBeInTheDocument();
    expect(screen.getByText("All 3 rows loaded")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more rows" })).toBeNull();
    expect(params(itemCalls().at(-1) as StubRequest).get("cursor")).toBe("c-next");
  });

  it("filters after typing settles, shows chips and removes them", async () => {
    const { itemCalls } = renderTab(() => ({ body: page() }));
    await screen.findByText("Place 1");

    await addFilter("name");
    // The new chip's control takes the focus.
    expect(screen.getByLabelText("Filter name")).toHaveFocus();
    // All three keys in one go, so no settle timer can fire between them, however
    // slow the machine: the count below is about the debounce, not the typing speed.
    await userEvent.setup({ delay: null }).keyboard("Pla");
    await addFilter("open");
    await chooseOption(screen.getByLabelText("Filter open"), "false");
    const open = { attr: "open", op: "eq", value: false };
    await waitFor(() =>
      expect(ruleOf(itemCalls().at(-1))).toEqual({
        all: [{ attr: "name", op: "contains", value: "Pla" }, open],
      }),
    );
    // Requests wait for the typing to settle: none for "P" or "Pl". (The two filters
    // may still settle apart on a slow machine, so this counts values, not requests.)
    const names = itemCalls().flatMap(
      (call) =>
        params(call)
          .get("filter")
          ?.match(/"contains","value":"[^"]*"/g) ?? [],
    );
    expect(new Set(names)).toEqual(new Set(['"contains","value":"Pla"']));
    const chips = screen.getByRole("list", { name: "Filters" });
    expect(within(chips).getAllByRole("listitem")).toHaveLength(2);
    // The estimate is for the whole table, so it is hidden while filtering.
    expect(screen.queryByText("About 1,234 rows")).toBeNull();

    await chooseOption(screen.getByLabelText("Filter name: match"), "is");
    await waitFor(() =>
      expect(ruleOf(itemCalls().at(-1))).toEqual({
        all: [{ attr: "name", op: "eq", value: "Pla" }, open],
      }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Remove filter on name" }));
    // A removed chip applies at once.
    expect(ruleOf(itemCalls().at(-1))).toEqual(open);
    expect(screen.queryByLabelText("Filter name")).toBeNull();
  });

  it("matches all or any of the filters, with several on one column (D-163)", async () => {
    const { itemCalls } = renderTab(() => ({ body: page() }));
    await screen.findByText("Place 1");
    await addFilter("gid");
    expect(screen.queryByLabelText("How filters combine")).toBeNull();
    await userEvent.type(screen.getByLabelText("Filter gid"), "1");
    await addFilter("gid");
    const second = screen.getByLabelText("Filter gid (2)");
    expect(second).toHaveFocus();
    await chooseOption(screen.getByLabelText("Filter gid (2): match"), "is between");
    await userEvent.type(second, "5");
    await userEvent.type(screen.getByLabelText("Filter gid (2): to"), "9");
    await chooseOption(screen.getByLabelText("How filters combine"), "Match any");
    await waitFor(() =>
      expect(ruleOf(itemCalls().at(-1))).toEqual({
        any: [
          { attr: "gid", op: "eq", value: 1 },
          {
            all: [
              { attr: "gid", op: "ge", value: 5 },
              { attr: "gid", op: "le", value: 9 },
            ],
          },
        ],
      }),
    );
  });

  it("says why a value does not fit, and that commas separate values", async () => {
    const { itemCalls } = renderTab(() => ({ body: page() }));
    await screen.findByText("Place 1");
    await addFilter("gid");
    const input = screen.getByLabelText("Filter gid");
    await userEvent.type(input, "abc");
    expect(screen.getByRole("alert")).toHaveTextContent("Value must be a number.");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription("Value must be a number.");
    await userEvent.clear(input);
    expect(screen.queryByRole("alert")).toBeNull();
    await chooseOption(screen.getByLabelText("Filter gid: match"), "is one of");
    await userEvent.type(screen.getByLabelText("Filter gid"), "1, 2");
    expect(screen.getByLabelText("Filter gid")).toHaveAccessibleDescription(
      /Commas separate values/,
    );
    await waitFor(() =>
      expect(ruleOf(itemCalls().at(-1))).toEqual({ attr: "gid", op: "in", values: [1, 2] }),
    );
    // The wrong value was never asked for.
    expect(itemCalls().some((call) => call.url.includes("abc"))).toBe(false);
  });

  it("shows the server's 400 message inline", async () => {
    renderTab((request) =>
      params(request).has("filter")
        ? {
            status: 400,
            body: { error: "invalid_query", message: "gid is not known." },
          }
        : { body: page() },
    );
    await screen.findByText("Place 1");
    await addFilter("gid");
    await userEvent.type(screen.getByLabelText("Filter gid"), "5");
    expect(await screen.findByRole("alert")).toHaveTextContent("gid is not known.");
  });

  it("counts the rows with the current filters on request", async () => {
    const { calls } = renderTab(() => ({ body: page() }), {
      routes: {
        [`GET ${ITEMS}/count`]: { body: { count: 42, elapsedMs: 15 } },
      },
    });
    await screen.findByText("Place 1");
    await addFilter("name");
    await userEvent.type(screen.getByLabelText("Filter name"), "P");
    await waitFor(() => expect(screen.queryByText("About 1,234 rows")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Count rows" }));
    expect(await screen.findByText("42 rows")).toBeInTheDocument();
    expect(screen.getByText("· 15 ms")).toBeInTheDocument();
    const count = calls.find((call) => call.path === `${ITEMS}/count`) as StubRequest;
    expect(ruleOf(count)).toEqual({ attr: "name", op: "contains", value: "P" });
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
    await addFilter("name");
    await userEvent.type(screen.getByLabelText("Filter name"), "Pla");
    await waitFor(() => expect(screen.queryByText("About 1,234 rows")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Export these rows" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByLabelText("Filter name")).toHaveValue("Pla");
    await waitFor(() =>
      expect(calls.find((call) => call.path.endsWith("/exports/estimate"))?.body).toMatchObject({
        filter: { attr: "name", op: "contains", value: "Pla" },
      }),
    );
  });

  it("has no export for a team that may not export", async () => {
    renderTab(() => ({ body: page() }), {
      layer: { ...layer, canExport: false },
      canAdminister: false,
    });
    await screen.findByText("Place 1");
    expect(screen.queryByRole("button", { name: "Export these rows" })).not.toBeInTheDocument();
  });

  it("highlights a selected row and zooms the map to it, then draws its geometry", async () => {
    renderTab(() => ({ body: page() }), {
      routes: {
        [`GET ${ITEMS}/2`]: { body: { item: item(2) } },
        [`GET ${ITEMS}/1`]: { status: 404, body: { error: "item_not_found", message: "No." } },
      },
    });
    await screen.findByText("Place 1");
    expect(await screen.findByTestId("layer-map")).toHaveTextContent("no highlight");

    await userEvent.click(screen.getByText("Place 2"));
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 2,2,2,2");
    expect(await screen.findByText(/highlight 2,2,2,2 geometry Point/)).toBeInTheDocument();
    const rows = screen.getAllByRole("row");
    expect(rows.find((item) => item.getAttribute("aria-selected") === "true")).toHaveTextContent(
      "Place 2",
    );
    // The panel under the map shows the feature in full.
    const panel = screen.getByRole("region", { name: "Feature 2" });
    expect(within(panel).getByText("Point")).toBeInTheDocument();
    expect(within(panel).getByText('{"a":1}')).toBeInTheDocument();

    // The box stays when the geometry cannot be loaded.
    await userEvent.click(screen.getByText("Place 1"));
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 1,1,1,1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId("layer-map")).not.toHaveTextContent("geometry");

    await userEvent.click(screen.getByRole("button", { name: "Close feature" }));
    expect(screen.getByTestId("layer-map")).toHaveTextContent("no highlight");
    expect(screen.queryByRole("region", { name: "Feature 1" })).toBeNull();
  });

  it("scrolls to the table and map when a feature opens, once for each (D-198)", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      renderTab(() => ({ body: page() }), {
        routes: { [`GET ${ITEMS}/2`]: { body: { item: item(2) } } },
      });
      await screen.findByText("Place 2");
      const mine = () =>
        scroll.mock.contexts.filter(
          (element) => (element as HTMLElement).dataset.testid === "data-split",
        ).length;
      expect(mine()).toBe(0);
      await userEvent.click(screen.getByText("Place 2"));
      const panel = await screen.findByRole("region", { name: "Feature 2" });
      // Under both, not beside the map.
      expect(panel.parentElement).toBe(screen.getByTestId("data-split"));
      expect(mine()).toBe(1);
      await userEvent.click(within(panel).getByRole("button", { name: "Close feature" }));
      expect(mine()).toBe(1);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("outlines a hovered row lightly", async () => {
    renderTab(() => ({ body: page() }));
    await userEvent.hover(await screen.findByText("Place 2"));
    expect(screen.getByTestId("hover")).toHaveTextContent("hover 2,2,2,2");
    await userEvent.unhover(screen.getByText("Place 2"));
    expect(screen.getByTestId("hover")).toHaveTextContent("no hover");
  });

  it("moves the selection with the keyboard, and Esc clears it", async () => {
    renderTab(() => ({ body: page({ rows: [row(1), row(2), row(3)], next: null }) }));
    await screen.findByText("Place 1");
    screen.getByRole("grid", { name: "Rows" }).focus();
    const selectedRow = () =>
      screen.getAllByRole("row").find((item) => item.getAttribute("aria-selected") === "true");
    await userEvent.keyboard("{ArrowDown}");
    expect(selectedRow()).toHaveTextContent("Place 1");
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(selectedRow()).toHaveTextContent("Place 3");
    await userEvent.keyboard("{Home}");
    expect(selectedRow()).toHaveTextContent("Place 1");
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 1,1,1,1");
    await userEvent.keyboard("{Escape}");
    expect(selectedRow()).toBeUndefined();
  });

  it("selects the feature clicked on the map, without moving the camera, and fetches it when not loaded", async () => {
    renderTab(() => ({ body: page() }), {
      routes: { [`GET ${ITEMS}/7`]: { body: { item: item(7) } } },
    });
    await screen.findByText("Place 1");
    await userEvent.click(screen.getByRole("button", { name: "Fake map click" }));
    const panel = await screen.findByRole("region", { name: "Feature 7" });
    expect(await within(panel).findByText("Place 7")).toBeInTheDocument();
    expect(within(panel).getByText("Point")).toBeInTheDocument();
    expect(screen.getByTestId("layer-map")).toHaveTextContent("highlight 7,7,7,7 geometry Point");
  });

  it("keeps only the rows in the map view on request, also when counting", async () => {
    const { itemCalls, calls } = renderTab(() => ({ body: page() }), {
      routes: { [`GET ${ITEMS}/count`]: { body: { count: 2, elapsedMs: 3 } } },
    });
    await screen.findByText("Place 1");
    await userEvent.click(screen.getByRole("button", { name: "Fake map move" }));
    expect(params(itemCalls().at(-1) as StubRequest).has("bbox")).toBe(false);

    await userEvent.click(screen.getByRole("switch", { name: "Only rows in the map view" }));
    await waitFor(() =>
      expect(params(itemCalls().at(-1) as StubRequest).get("bbox")).toBe("13.12346,52,13.5,52.5"),
    );
    expect(screen.queryByText("About 1,234 rows")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Count rows" }));
    await screen.findByText("2 rows");
    const count = calls.find((call) => call.path === `${ITEMS}/count`) as StubRequest;
    expect(params(count).get("bbox")).toBe("13.12346,52,13.5,52.5");

    // The box is not exported, and the button does not say it is (D-153).
    expect(screen.getByRole("button", { name: "Export all rows" })).toBeInTheDocument();
    await addFilter("name");
    await userEvent.type(screen.getByLabelText("Filter name"), "P");
    expect(await screen.findByRole("button", { name: "Export filtered rows" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove filter on name" }));

    // Without the map there is no view to keep to.
    await userEvent.click(screen.getByRole("button", { name: "Show map" }));
    expect(screen.queryByTestId("layer-map")).toBeNull();
    expect(screen.getByRole("switch", { name: "Only rows in the map view" })).not.toBeChecked();
    expect(await screen.findByText("About 1,234 rows")).toBeInTheDocument();
  });

  describe("sorting (D-164)", () => {
    const header = (name: string | RegExp) => screen.getByRole("columnheader", { name });
    const sortBy = (name: string) =>
      userEvent.click(within(header(name)).getByRole("button", { name }));
    const lastSort = (calls: StubRequest[]) => params(calls.at(-1) as StubRequest).get("sort");

    it("sorts ascending, descending, then not, from the first page, keeping the selection", async () => {
      const { itemCalls } = renderTab(
        (request) => ({
          body: params(request).has("cursor")
            ? page({ rows: [row(3)], next: null })
            : page({
                rows: params(request).get("sort") === "-name" ? [row(2), row(1)] : [row(1), row(2)],
              }),
        }),
        { routes: { [`GET ${ITEMS}/2`]: { body: { item: item(2) } } } },
      );
      await userEvent.click(await screen.findByText("Place 2"));
      await userEvent.click(screen.getByRole("button", { name: "Load more rows" }));
      await screen.findByText("Place 3");
      expect(header("name")).toHaveAttribute("aria-sort", "none");
      expect(header("tags")).not.toHaveAttribute("aria-sort");

      await sortBy("name");
      expect(header("name")).toHaveAttribute("aria-sort", "ascending");
      expect(within(header("name")).getByRole("button")).toHaveFocus();
      await waitFor(() => expect(lastSort(itemCalls())).toBe("name"));
      expect(params(itemCalls().at(-1) as StubRequest).has("cursor")).toBe(false);
      await waitFor(() => expect(screen.queryByText("Place 3")).toBeNull());

      await sortBy("name");
      expect(header("name")).toHaveAttribute("aria-sort", "descending");
      await waitFor(() => expect(lastSort(itemCalls())).toBe("-name"));
      await waitFor(() => expect(screen.getAllByRole("row")[1]).toHaveTextContent("Place 2"));
      expect(screen.getAllByRole("row")[1]).toHaveAttribute("aria-selected", "true");
      // The next page keeps the order.
      await userEvent.click(screen.getByRole("button", { name: "Load more rows" }));
      await waitFor(() =>
        expect(params(itemCalls().at(-1) as StubRequest).get("cursor")).toBe("c-next"),
      );
      expect(lastSort(itemCalls())).toBe("-name");

      await sortBy("name");
      expect(header("name")).toHaveAttribute("aria-sort", "none");
    });

    it("says why a column cannot be sorted, and asks for nothing", async () => {
      const { itemCalls } = renderTab(() => ({
        body: page({ sorting: { columns: ["gid"], limited: "too_large" } }),
      }));
      await screen.findByText("Place 1");
      const before = itemCalls().length;
      const button = within(header("name")).getByRole("button");
      expect(button).toHaveAttribute("aria-disabled", "true");
      await userEvent.click(button);
      expect(itemCalls()).toHaveLength(before);
      await userEvent.hover(button);
      expect(
        await screen.findByText(/the table is large and this column has no index/),
      ).toBeInTheDocument();
    });

    it("moves between the headers with the arrow keys, as one tab stop", async () => {
      renderTab(() => ({ body: page() }));
      await screen.findByText("Place 1");
      screen.getByRole("grid", { name: "Rows" }).focus();
      await userEvent.tab();
      expect(within(header(/gid$/)).getByRole("button")).toHaveFocus();
      await userEvent.keyboard("{ArrowRight}{Enter}");
      expect(header("name")).toHaveAttribute("aria-sort", "ascending");
      await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
      expect(within(header("tags")).getByRole("button")).toHaveFocus();
      await userEvent.tab();
      expect(within(header("tags")).getByRole("button")).not.toHaveFocus();
      expect(within(header("name")).getByRole("button")).not.toHaveFocus();
    });

    it("shows why a sort failed, and removes it on request", async () => {
      const { itemCalls } = renderTab((request) =>
        params(request).has("sort")
          ? {
              status: 400,
              body: { error: "sort_not_available", message: "The table is too large to sort." },
            }
          : { body: page() },
      );
      await screen.findByText("Place 1");
      await sortBy("name");
      expect(await screen.findByRole("alert")).toHaveTextContent("The table is too large to sort.");
      expect(screen.getByText("Place 1")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Remove sorting" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(header("name")).toHaveAttribute("aria-sort", "none");
      expect(lastSort(itemCalls().slice(0, 1))).toBeNull();
    });

    it("stops sorting by a column that is hidden", async () => {
      const { itemCalls } = renderTab(() => ({ body: page() }));
      await screen.findByText("Place 1");
      await sortBy("name");
      await waitFor(() => expect(lastSort(itemCalls())).toBe("name"));
      await userEvent.click(screen.getByRole("button", { name: "Columns" }));
      await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "name" }));
      await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "name" }));
      await waitFor(() => expect(header("name")).toHaveAttribute("aria-sort", "none"));
    });
  });

  it("notes a row rule for non-admins", async () => {
    renderTab(() => ({ body: page() }), {
      layer: { ...layer, access: "rows" },
      canAdminister: false,
    });
    expect(
      await screen.findByText("Showing only the rows your teams can read."),
    ).toBeInTheDocument();
  });

  it("explains rows without an id, linking admins to the fields", async () => {
    renderTab(() => ({
      body: page({ featureId: null, rows: [row(1, { id: null }), row(2, { id: null })] }),
    }));
    await screen.findByText("Place 1");
    expect(screen.getByText(/Rows have no id: pick a feature id column in/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Fields" })).toHaveAttribute(
      "href",
      `/layers/${layer.id}/fields`,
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

    it("has no edit controls for a team that may not edit", async () => {
      renderTab(() => ({ body: page() }), {
        layer: { ...editable, canEdit: false },
        canAdminister: false,
      });
      await screen.findByText("Place 1");
      expect(screen.queryByRole("button", { name: /^Edit feature/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Add feature" })).toBeNull();
    });

    it("shows a row outside the write rule as read-only, with the reason, and E does nothing (D-166)", async () => {
      const { calls } = renderTab(
        () => ({ body: page({ rows: [row(1), row(2, { editable: false })] }) }),
        {
          layer: editable,
          canAdminister: false,
          routes: {
            [`GET ${ITEMS}/1`]: { body: { item: item(1) } },
            [`GET ${ITEMS}/2`]: { body: { item: item(2, { editable: false }) } },
          },
        },
      );
      await userEvent.click(await screen.findByText("Place 2"));
      const panel = await screen.findByRole("region", { name: "Feature 2" });
      expect(panel).toHaveTextContent("Read-only: your teams may read this row, but not edit it.");
      expect(within(panel).queryByRole("button", { name: /^Edit feature/ })).toBeNull();
      await userEvent.keyboard("e");
      expect(screen.queryByRole("region", { name: "Feature" })).toBeNull();
      expect(calls.some((call) => call.method === "PATCH")).toBe(false);

      await userEvent.click(screen.getByText("Place 1"));
      expect(await screen.findByRole("button", { name: "Edit feature 1" })).toBeInTheDocument();
      expect(screen.queryByText(/^Read-only/)).toBeNull();
    });

    it("says why nothing on the layer can be edited", () => {
      const none = { canEdit: false, editBlock: null };
      expect(readOnlyReason(none, { abilities: [] }, false)).toMatch(/needs the Editor role/);
      expect(readOnlyReason(none, EDITOR, false)).toMatch(/none of your teams/);
      expect(readOnlyReason({ canEdit: false, editBlock: "not_upload" }, ADMIN, false)).toMatch(
        /no features to edit/,
      );
      const locked = { canEdit: false, editBlock: "locked" as const };
      expect(readOnlyReason(locked, EDITOR, false)).toMatch(/locked\. An admin can allow them/);
      expect(readOnlyReason({ ...locked, editBlock: "paused" }, EDITOR, false)).toMatch(
        /paused\. An admin can see why/,
      );
      // Someone who couldn't edit without the lock hears what keeps them from it.
      expect(readOnlyReason(locked, { abilities: [] }, false)).toMatch(/needs the Editor role/);
      expect(readOnlyReason({ canEdit: true, editBlock: null }, EDITOR, true)).toBeNull();
      expect(readOnlyReason({ canEdit: true, editBlock: null }, EDITOR, undefined)).toBeNull();
    });

    it("says editing waits while the data is being replaced", async () => {
      renderTab(() => ({ body: page() }), {
        layer: { ...editable, canEdit: false, editBlock: "replace_active" },
      });
      await screen.findByText("Place 1");
      expect(
        screen.getByText("The layer's data is being replaced. Editing is back once that finishes."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Edit feature/ })).toBeNull();
    });

    it("does not tell a non-admin about a replace", async () => {
      renderTab(() => ({ body: page() }), {
        layer: { ...editable, canEdit: false, editBlock: "replace_active" },
        canAdminister: false,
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
      await editRow(2);
      const form = await screen.findByRole("form", { name: "Feature 2" });
      expect(screen.getByTestId("session")).toHaveTextContent("session item:2:etag-2:");
      expect(screen.getByTestId("session")).toHaveTextContent("reshape");

      await userEvent.click(screen.getByRole("button", { name: "Fake draw" }));
      expect(within(form).getByText("Geometry changed")).toBeInTheDocument();
      // All undone is no change; and then changed after all.
      await userEvent.click(screen.getByRole("button", { name: "Fake undo" }));
      expect(within(form).queryByText("Geometry changed")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Fake draw" }));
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
      // The history under the rows has the save too (D-198).
      await waitFor(() =>
        expect(
          calls.filter((call) => call.path === `/api/layers/${layer.id}/edits`).length,
        ).toBeGreaterThan(1),
      );
    });

    it("shows a restore from the layer's history in the rows and on the map (D-198)", async () => {
      const EDIT = {
        id: "e1",
        featureId: "2",
        action: "update",
        user: { id: "u1", name: "Ada", email: "ada@example.org" },
        key: null,
        createdAt: "2026-12-20T10:00:00Z",
        before: { type: "Feature", id: 2, properties: { name: "Before" }, geometry: null },
        after: { type: "Feature", id: 2, properties: { name: "Place 2" }, geometry: null },
        restoreBlock: null,
      };
      const RESTORE = `/api/layers/${layer.id}/edits/e1/restore`;
      const { calls } = renderTab(() => ({ body: page() }), {
        layer: editable,
        routes: {
          [`GET /api/layers/${layer.id}/edits`]: { body: { edits: [EDIT], next: null } },
          [`GET ${ITEMS}/2`]: { body: { item: item(2) } },
          [`GET ${RESTORE}`]: {
            body: {
              featureId: "2",
              action: "update",
              laterEdits: 0,
              leftOut: [],
              changedElsewhere: [],
              onlyElsewhere: false,
              etag: "x",
            },
          },
          [`POST ${RESTORE}`]: { body: { item: item(2), revision: 5, leftOut: [] } },
          [`GET /api/layers/${layer.id}`]: { body: { layer: editable } },
        },
      });
      await screen.findByText("Place 1");
      const history = within(await screen.findByRole("region", { name: "Edit history" }));
      await userEvent.click(await history.findByRole("button", { name: "Restore" }));
      const dialog = within(await screen.findByRole("alertdialog"));
      await dialog.findByText(/gets the values and shape/);
      const before = calls.filter((call) => call.path === ITEMS).length;
      await userEvent.click(dialog.getByRole("button", { name: "Restore" }));
      expect(await screen.findByRole("region", { name: "Feature 2" })).toBeInTheDocument();
      expect(screen.getByTestId("tiles")).toHaveTextContent("tiles 1");
      await waitFor(() =>
        expect(calls.filter((call) => call.path === ITEMS).length).toBeGreaterThan(before),
      );
    });

    it("shows the feature's own history and restores from it (D-181)", async () => {
      let name = "Place 2";
      const feature = (value: string) => ({
        type: "Feature",
        id: 2,
        properties: { name: value },
        geometry: null,
      });
      const EDIT = {
        id: "e1",
        featureId: "2",
        action: "update",
        user: { id: "u1", name: "Ada" },
        key: { name: "Nightly" },
        createdAt: "2026-12-20T10:00:00Z",
        before: feature("Before"),
        after: feature("Place 2"),
        restoreBlock: null,
      };
      const RESTORE = `/api/layers/${layer.id}/edits/e1/restore`;
      const now = () => item(2, { properties: { name, gid: 2, open: true, tags: null } });
      const { calls } = renderTab(() => ({ body: page() }), {
        layer: editable,
        canAdminister: false,
        routes: {
          [`GET ${ITEMS}/2`]: () => ({ body: { item: now() } }),
          [`GET ${ITEMS}/2/edits`]: { body: { edits: [EDIT], next: null } },
          [`GET ${RESTORE}`]: {
            body: {
              featureId: "2",
              action: "update",
              laterEdits: 0,
              leftOut: [],
              changedElsewhere: [],
              onlyElsewhere: false,
              etag: "x",
            },
          },
          [`POST ${RESTORE}`]: () => {
            name = "Before";
            return { body: { item: now(), revision: 5, leftOut: [] } };
          },
          [`GET /api/layers/${layer.id}`]: { body: { layer: editable } },
        },
      });
      await userEvent.click(await screen.findByText("Place 2"));
      const panel = within(await screen.findByRole("region", { name: "Feature 2" }));
      const toggle = await panel.findByRole("button", { name: "History" });
      expect(calls.some((call) => call.path.endsWith("/edits"))).toBe(false);
      await userEvent.click(toggle);
      const list = await panel.findByRole("list", { name: "Edits of this feature" });
      expect(list).toHaveTextContent("Ada");
      expect(list).toHaveTextContent("with key “Nightly”");
      expect(list).toHaveTextContent("Before → Place 2");
      await userEvent.click(within(list).getByRole("button", { name: /^Restore to before/ }));
      const dialog = within(await screen.findByRole("alertdialog"));
      await dialog.findByText(/gets the values and shape/);
      await userEvent.click(dialog.getByRole("button", { name: "Restore" }));
      expect(await screen.findByText("Restored.")).toBeInTheDocument();
      expect(screen.getByTestId("tiles")).toHaveTextContent("tiles 1");
      // The panel's own value, above the history.
      await waitFor(() =>
        expect(
          panel.getAllByText("name", { selector: "dt" })[0]?.nextElementSibling,
        ).toHaveTextContent(/^Before$/),
      );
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

    describe("with photos and files (D-186)", () => {
      const withFiles = {
        ...layer,
        sourceType: "upload" as const,
        canEdit: true,
        attachments: { enabled: true, private: false },
      };
      const FILES = `${ITEMS}/9/attachments`;
      const photo = new File(["x"], "site.jpg", { type: "image/jpeg" });
      const routes = (post: () => { status?: number; body?: unknown }) => ({
        [`POST ${ITEMS}`]: { status: 201, body: { item: item(9), data: "d1", revision: 4 } },
        [`GET ${ITEMS}/9`]: { body: { item: item(9), data: "d1" } },
        [`GET ${ITEMS}/1`]: { body: { item: item(1), data: "d1" } },
        [`GET ${ITEMS}/1/attachments`]: { body: { attachments: [] } },
        [`GET ${FILES}`]: { body: { attachments: [] } },
        [`POST ${FILES}`]: post,
        "GET /api/attachments/settings": { body: { maxBytes: 100, perFeature: 3 } },
        [`GET /api/layers/${layer.id}`]: { body: { layer: withFiles } },
      });

      it("sends a new feature's files once it is saved, and tells a failure elsewhere", async () => {
        const { calls } = renderTab(() => ({ body: page() }), {
          layer: withFiles,
          routes: routes(() => ({ status: 500, body: { error: "x", message: "Broken." } })),
        });
        await screen.findByText("Place 1");
        await userEvent.click(screen.getByRole("button", { name: "Add feature" }));
        await userEvent.upload(await screen.findByLabelText("Choose photos and files"), photo);
        expect(calls.some((call) => call.path === FILES)).toBe(false);
        const leaving = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(leaving);
        expect(leaving.defaultPrevented).toBe(true);

        await userEvent.click(screen.getByRole("button", { name: "Fake draw" }));
        await userEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() =>
          expect(
            calls.find((call) => call.path === FILES && call.method === "POST")?.body,
          ).toMatchObject({ data: "d1", filename: "site.jpg" }),
        );
        // The panel of the new feature shows it; another feature leaves a note.
        expect(await screen.findByText("Broken.")).toBeInTheDocument();
        await userEvent.click(screen.getByText("Place 1"));
        expect(await screen.findByText(/1 file was not added to feature 9/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Show feature 9" }));
        expect(await screen.findByText("Broken.")).toBeInTheDocument();
      });

      it("opens at the files from Add photos, and at the top from Edit", async () => {
        const into = vi.fn();
        Element.prototype.scrollIntoView = function (this: Element) {
          into(this.getAttribute("aria-labelledby") && this.querySelector("h3")?.textContent);
        };
        try {
          renderTab(() => ({ body: page() }), {
            layer: withFiles,
            routes: routes(() => ({ status: 500 })),
          });
          await userEvent.click(await screen.findByText("Place 1"));
          await userEvent.click(await screen.findByRole("button", { name: "Add photos" }));
          const add = await screen.findByRole("button", { name: "Add photos or files" });
          await waitFor(() => expect(add).toHaveFocus());
          expect(into).toHaveBeenCalledWith("Photos and files");

          await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
          into.mockClear();
          await userEvent.click(await screen.findByRole("button", { name: "Edit feature 1" }));
          expect(
            await screen.findByRole("button", { name: "Add photos or files" }),
          ).not.toHaveFocus();
          expect(into).not.toHaveBeenCalledWith("Photos and files");
        } finally {
          Reflect.deleteProperty(Element.prototype, "scrollIntoView");
        }
      });

      it("forgets the files of a new feature that is cancelled", async () => {
        const { calls } = renderTab(() => ({ body: page() }), {
          layer: withFiles,
          routes: routes(() => ({ status: 500 })),
        });
        await screen.findByText("Place 1");
        await userEvent.click(screen.getByRole("button", { name: "Add feature" }));
        await userEvent.upload(await screen.findByLabelText("Choose photos and files"), photo);
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        const ask = async () =>
          within(await screen.findByRole("alertdialog", { name: "Discard the new feature?" }));
        await userEvent.click((await ask()).getByRole("button", { name: "Keep editing" }));
        expect(await screen.findByText("Sent once the feature is saved")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await userEvent.click((await ask()).getByRole("button", { name: "Discard" }));
        await waitFor(() => expect(screen.queryByRole("form", { name: "New feature" })).toBeNull());
        const leaving = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(leaving);
        expect(leaving.defaultPrevented).toBe(false);
        expect(calls.some((call) => call.method === "POST")).toBe(false);
      });
    });

    it("cancels without a request", async () => {
      const { calls } = renderTab(() => ({ body: page() }), {
        layer: editable,
        routes: { [`GET ${ITEMS}/1`]: { body: { item: item(1) } } },
      });
      await screen.findByText("Place 1");
      await editRow(1);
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
      await editRow(1);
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

describe("field settings on the Data tab (D-158, D-159)", () => {
  const labelled: Layer = {
    ...layer,
    attributes: [
      { name: "gid", type: "integer" },
      { name: "name", type: "text" },
      { name: "area", type: "double precision" },
      { name: "site", type: "text" },
      { name: "photo", type: "text" },
    ],
    fields: [
      { name: "area", label: "Area", format: { decimals: 1, suffix: " ha" } },
      { name: "site", label: "Website", display: "link" },
      { name: "photo", label: "Photo", display: "image" },
    ],
  };
  const properties = {
    gid: 1,
    name: "Place 1",
    area: 2.3456,
    site: "https://example.org/a",
    photo: "https://example.org/a.jpg",
  };
  const show = () =>
    renderTab(() => ({ body: page({ rows: [row(1, { properties })], next: null }) }), {
      layer: labelled,
      routes: { [`GET ${ITEMS}/1`]: { body: { item: item(1, { properties }) } } },
    });

  it("names and orders the columns, with the column in the tooltip", async () => {
    show();
    await screen.findByText("Place 1");
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["Geometry", "gid", "Area", "Website", "Photo", "name"]);
    await userEvent.hover(screen.getByRole("button", { name: "Area" }));
    expect(await screen.findByText("area · double precision")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Columns" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Website" })).toBeInTheDocument();
  });

  it("formats cells, and opens a link without selecting its row", async () => {
    show();
    const cell = await screen.findByText(/^2[.,]3 ha$/);
    expect(cell).toHaveAttribute("title", "2.3456");
    const link = screen.getByRole("link", { name: "https://example.org/a" });
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAttribute("target", "_blank");
    link.addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);
    expect(screen.queryByRole("region", { name: "Feature 1" })).toBeNull();
    // An image is only a link in the table: nothing is loaded from its host.
    expect(screen.getByRole("link", { name: "https://example.org/a.jpg" })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /example/ })).toBeNull();
  });

  it("shows the image in the feature panel, and its address when it fails to load", async () => {
    show();
    await userEvent.click(await screen.findByText("Place 1"));
    const panel = await screen.findByRole("region", { name: "Feature 1" });
    expect(within(panel).getByText("Website")).toBeInTheDocument();
    const image = within(panel).getByRole("img", { name: "https://example.org/a.jpg" });
    expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(image).toHaveAttribute("loading", "lazy");
    fireEvent.error(image);
    expect(within(panel).queryByRole("img", { name: /example/ })).toBeNull();
    expect(within(panel).getByText("https://example.org/a.jpg")).toBeInTheDocument();
  });

  it("draws Markdown in the feature panel, and gives the cell its first line (D-189)", async () => {
    const properties = { gid: 1, name: "## The **oak**\n\n- old" };
    renderTab(() => ({ body: page({ rows: [row(1, { properties })], next: null }) }), {
      layer: { ...labelled, fields: [{ name: "name", display: "markdown" }] },
      routes: { [`GET ${ITEMS}/1`]: { body: { item: item(1, { properties }) } } },
    });
    await userEvent.click(await screen.findByText("The oak"));
    const panel = await screen.findByRole("region", { name: "Feature 1" });
    expect(await within(panel).findByRole("heading", { name: "The oak" })).toBeInTheDocument();
    expect(within(panel).getByRole("listitem")).toHaveTextContent("old");
  });

  it("tells two columns with the same label apart in the menus", async () => {
    const fields = [
      { name: "site", label: "Address" },
      { name: "photo", label: "Address" },
    ];
    renderTab(() => ({ body: page({ rows: [row(1, { properties })], next: null }) }), {
      layer: { ...labelled, fields },
    });
    await screen.findByText("Place 1");
    await userEvent.click(screen.getByRole("button", { name: "Columns" }));
    expect(
      await screen.findByRole("menuitemcheckbox", { name: "Address (photo)" }),
    ).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await addFilter("Address (site)");
    expect(await screen.findByRole("textbox", { name: "Filter Address (site)" })).toBeVisible();
  });

  it("filters by label and asks by column", async () => {
    const { itemCalls } = show();
    await screen.findByText("Place 1");
    await addFilter("Website");
    const input = await screen.findByRole("textbox", { name: "Filter Website" });
    await waitFor(() => expect(input).toHaveFocus());
    await userEvent.type(input, "org");
    await waitFor(() =>
      expect(ruleOf(itemCalls().at(-1))).toEqual({ attr: "site", op: "contains", value: "org" }),
    );
    expect(screen.getByRole("button", { name: "Remove filter on Website" })).toBeInTheDocument();
  });
});

describe("a layer that starts empty (D-179)", () => {
  const empty = () => ({ body: page({ rows: [], next: null, estimatedCount: 0 }) });
  const drawable = { ...layer, geometryType: "MultiPoint", canEdit: true };

  it("opens with a first feature to draw, once", async () => {
    stubFetch({ [`GET ${ITEMS}`]: empty });
    const { current } = renderAt(
      `/layers/${layer.id}/data?draw=1`,
      <CurrentUserProvider user={ADMIN}>
        <DataTab layer={drawable} canManage />
      </CurrentUserProvider>,
    );
    expect(await screen.findByTestId("session")).toHaveTextContent("draw");
    expect(screen.getByRole("form", { name: "New feature" })).toBeInTheDocument();
    await waitFor(() => expect(current()).toBe(`/layers/${layer.id}/data`));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("session")).toBeNull();
    expect(screen.getByText(/Use Add feature to draw the first one/)).toBeInTheDocument();
  });

  it("does not draw for someone who can't edit", async () => {
    stubFetch({ [`GET ${ITEMS}`]: empty });
    const { current } = renderAt(
      `/layers/${layer.id}/data?draw=1`,
      <CurrentUserProvider user={EDITOR}>
        <DataTab layer={{ ...drawable, canEdit: false }} canManage={false} />
      </CurrentUserProvider>,
    );
    expect(await screen.findByText("No rows.")).toBeInTheDocument();
    await waitFor(() => expect(current()).toBe(`/layers/${layer.id}/data`));
    expect(screen.queryByTestId("session")).toBeNull();
  });
});

function RenamingHost() {
  const { data } = useSWR<{ layer: Layer }>(`/api/layers/${layer.id}`);
  return data ? <RenamingPage target={data.layer} /> : null;
}

/** The page's part: it follows field changes, and here also starts one. */
function RenamingPage({ target }: { target: Layer }) {
  useFollowFieldChanges(target, true);
  const start = useStartFieldChange(target.id);
  return (
    <>
      <button
        type="button"
        onClick={() => void start({ action: "rename", name: "name", newName: "title" })}
      >
        Rename
      </button>
      <DataTab layer={target} canManage />
    </>
  );
}

describe("a field renamed meanwhile (D-178)", () => {
  afterEach(resetFieldChangesForTests);

  it("loads the rows again, and the filter and the open form follow", async () => {
    let target: Layer = { ...layer, sourceType: "upload", geometryType: "Point", canEdit: true };
    let named = "name";
    const JOB = "job-1";
    let job: Record<string, unknown> = {
      id: JOB,
      type: "layer_fields",
      status: "running",
      progress: 0.5,
      layerId: layer.id,
    };
    const rowNow = (gid: number) =>
      row(gid, { properties: { [named]: `Place ${gid}`, gid, open: true, tags: null } });
    const { calls } = stubFetch({
      [`GET /api/layers/${layer.id}`]: () => ({ body: { layer: target } }),
      [`GET ${ITEMS}`]: () => ({ body: page({ rows: [rowNow(1)], next: null }) }),
      [`GET ${ITEMS}/1`]: () => ({
        body: { item: item(1, { properties: rowNow(1).properties }) },
      }),
      [`PATCH ${ITEMS}/1`]: () => ({ body: { item: item(1), revision: 5 } }),
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
      [`GET /api/jobs/${JOB}`]: () => ({ body: { job } }),
      [`PATCH /api/layers/${layer.id}/fields/name`]: () => ({ status: 202, body: { job } }),
    });
    renderAt(
      `/layers/${layer.id}/data`,
      <CurrentUserProvider user={ADMIN}>
        <RenamingHost />
      </CurrentUserProvider>,
    );
    await userEvent.click(await screen.findByText("Place 1"));
    await userEvent.click(await screen.findByRole("button", { name: /^Edit/ }));
    const input = await within(await screen.findByRole("form")).findByLabelText("name text");
    await userEvent.type(input, "!");
    await userEvent.click(screen.getByRole("button", { name: "Rename" }));

    named = "title";
    target = {
      ...target,
      attributes: target.attributes.map((attribute) =>
        attribute.name === "name" ? { ...attribute, name: "title" } : attribute,
      ),
    };
    job = { ...job, status: "succeeded", progress: 1 };
    const renamed = await within(screen.getByRole("form")).findByLabelText(
      "title text",
      {},
      { timeout: 4000 },
    );
    expect(renamed).toHaveValue("Place 1!");
    expect(screen.getByTestId("tiles")).toHaveTextContent("tiles 1");
    // The table has the rows under the new name.
    const table = screen.getByRole("grid");
    expect(await within(table).findByText("Place 1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        calls.find((call) => call.path === `${ITEMS}/1` && call.method === "PATCH")?.body,
      ).toEqual({ properties: { title: "Place 1!" } }),
    );
  });
});

describe("the rows that break a rule (D-180)", () => {
  const ruled = {
    ...layer,
    canEdit: true,
    fields: [
      {
        name: "name",
        rules: { required: true as const, choices: [{ value: "Place 1", label: "First" }] },
      },
    ],
  };
  const COUNT = { [`GET ${ITEMS}/count`]: { body: { count: 1, elapsedMs: 3 } } };

  it("are shown on request, with their count", async () => {
    const { itemCalls, calls } = renderTab(
      (request) => ({
        body: page({
          rows: params(request).get("broken") ? [row(2)] : [row(1), row(2)],
          next: null,
        }),
      }),
      { layer: ruled, routes: COUNT },
    );
    // A choice shows its label.
    expect(await screen.findByText("First")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: "Breaks a rule" }));
    expect(await screen.findByText("1 row")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("First")).toBeNull());
    expect(params(itemCalls().at(-1) as StubRequest).get("broken")).toBe("true");
    const count = calls.find((call) => call.path === `${ITEMS}/count`) as StubRequest;
    expect(params(count).get("broken")).toBe("true");
  });

  it("says beside the switch when counting them takes too long", async () => {
    renderTab(() => ({ body: page() }), {
      layer: ruled,
      routes: {
        [`GET ${ITEMS}/count`]: {
          status: 503,
          body: { error: "query_timed_out", message: "Counting took too long." },
        },
      },
    });
    await userEvent.click(await screen.findByRole("switch", { name: "Breaks a rule" }));
    expect(await screen.findByText("Counting took too long.")).toHaveAttribute("role", "status");
  });

  it("aren't offered without rules, or to someone who can't edit", async () => {
    renderTab(() => ({ body: page() }), { layer: { ...ruled, canEdit: false } });
    await screen.findByText("First");
    expect(screen.queryByRole("switch", { name: "Breaks a rule" })).toBeNull();
  });
});

describe("a registered table (D-192)", () => {
  const unlocked: Layer = {
    ...layer,
    geometryType: "MultiPoint",
    canEdit: true,
    editBlock: null,
    editing: { add: false, delete: false, shape: true, readOnlyFields: ["tags"] },
  };
  const LAYER = `/api/layers/${layer.id}`;
  const routes = {
    [`GET ${ITEMS}/1`]: { body: { item: item(1), data: "d1" } },
    [`GET ${LAYER}`]: { body: { layer: unlocked } },
  };

  it("offers changing, not adding or deleting, and shows what the table made of it", async () => {
    const { calls } = renderTab(() => ({ body: page() }), {
      layer: unlocked,
      routes: {
        ...routes,
        [`PATCH ${ITEMS}/1`]: {
          body: {
            item: item(1, { properties: { name: "TRIGGERED", gid: 1, open: true, tags: null } }),
            revision: 4,
          },
        },
      },
    });
    await screen.findByText("Place 1");
    expect(screen.queryByRole("button", { name: "Add feature" })).toBeNull();
    await editRow(1);
    expect(await screen.findByRole("form", { name: "Feature 1" })).toBeInTheDocument();
    expect(screen.getByTestId("session")).toHaveTextContent("reshape");
    expect(screen.queryByRole("button", { name: "Delete feature" })).toBeNull();
    expect(screen.getByLabelText("tags (read-only)")).toHaveAttribute("readonly");

    await userEvent.type(screen.getByLabelText("name text"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const panel = await screen.findByRole("region", { name: "Feature 1" });
    await waitFor(() => expect(panel).toHaveTextContent("TRIGGERED"));
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({
      properties: { name: "Place 1!" },
    });
  });

  it("doesn't start a new feature from ?draw=1", async () => {
    stubFetch({ [`GET ${ITEMS}`]: { body: page({ rows: [], next: null }) } });
    renderAt(
      `/layers/${layer.id}/data?draw=1`,
      <CurrentUserProvider user={ADMIN}>
        <DataTab layer={unlocked} canManage />
      </CurrentUserProvider>,
    );
    expect(await screen.findByText("No rows.")).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "New feature" })).toBeNull();
  });

  it("has no drawing when the shape can't be changed, and says why", async () => {
    renderTab(() => ({ body: page() }), {
      layer: {
        ...unlocked,
        geometryType: "MultiPointZ",
        editing: { add: false, delete: false, shape: false, readOnlyFields: [] },
      },
      routes,
    });
    await screen.findByText("Place 1");
    await editRow(1);
    expect(await screen.findByRole("form", { name: "Feature 1" })).toHaveTextContent(
      "The shape can't be changed here: the shapes have heights, which the map would lose.",
    );
    expect(screen.queryByTestId("session")).toBeNull();
  });

  it.each([
    ["locked", "changes to this table are locked"],
    ["paused", "editing this table is paused"],
  ] as const)("says why when %s, with a way to it for an admin only", async (editBlock, text) => {
    const target = { ...unlocked, canEdit: false, editBlock, editing: null };
    renderTab(() => ({ body: page() }), { layer: target, routes });
    await userEvent.click(await screen.findByText("Place 1"));
    const panel = await screen.findByRole("region", { name: "Feature 1" });
    expect(panel).toHaveTextContent(text);
    expect(within(panel).getByRole("link", { name: "Open Editing" })).toHaveAttribute(
      "href",
      "#editing",
    );
    expect(within(panel).queryByRole("button", { name: /^Edit feature/ })).toBeNull();
    expect(screen.queryAllByRole("link", { name: "See why" })).toHaveLength(
      editBlock === "paused" ? 1 : 0,
    );

    cleanup();
    renderTab(() => ({ body: page() }), { layer: target, routes, canAdminister: false });
    await userEvent.click(await screen.findByText("Place 1"));
    const theirs = await screen.findByRole("region", { name: "Feature 1" });
    expect(theirs).toHaveTextContent(/An admin can/);
    expect(within(theirs).queryByRole("link")).toBeNull();
    expect(screen.queryByRole("link", { name: "See why" })).toBeNull();
  });

  it("never asks for photos and files, unlocked or not", async () => {
    const { calls } = renderTab(() => ({ body: page() }), {
      layer: { ...unlocked, attachments: { enabled: true, private: false } },
      routes,
    });
    await screen.findByText("Place 1");
    await editRow(1);
    await screen.findByRole("form", { name: "Feature 1" });
    expect(screen.queryByText("Photos and files")).toBeNull();
    expect(calls.some((call) => call.path.includes("attachments"))).toBe(false);
  });
});
