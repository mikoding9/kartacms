import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { EditHistory } from "./EditHistory.tsx";
import { describeEdit, type FeatureEdit } from "./edits.ts";

afterEach(() => vi.unstubAllGlobals());

const LAYER = { id: "l1" };
const PATH = "/api/layers/l1/edits";

const point = (x: number, y: number) => ({ type: "Point", coordinates: [x, y] });
const feature = (id: number, properties: Record<string, unknown>, geometry = point(1, 2)) => ({
  type: "Feature" as const,
  id,
  properties,
  geometry,
});

function edit(overrides: Partial<FeatureEdit>): FeatureEdit {
  return {
    id: "e1",
    featureId: "7",
    action: "update",
    user: { id: "u1", name: "Ada Admin", email: "ada@example.org" },
    createdAt: "2026-12-20T10:00:00Z",
    before: feature(7, { name: "Old", population: 10 }),
    after: feature(7, { name: "New", population: 10 }),
    ...overrides,
  };
}

const FIRST: FeatureEdit[] = [
  edit({}),
  edit({
    id: "e2",
    featureId: "8",
    action: "insert",
    user: null,
    before: null,
    after: feature(8, { name: "Added", population: null }),
  }),
  edit({
    id: "e3",
    featureId: "9",
    action: "delete",
    before: feature(9, { name: "Gone" }),
    after: null,
  }),
];

function renderHistory(routes = {}) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { edits: FIRST, next: null } },
    ...routes,
  });
  renderAt("/layers/l1", <EditHistory layer={LAYER} />);
  return stub;
}

const card = async () => within(await screen.findByRole("region", { name: "Edit history" }));

describe("Edit history", () => {
  it("lists edits with time, user, action and feature id", async () => {
    renderHistory();
    const history = await card();
    const changed = await history.findByRole("row", { name: "Changed feature 7" });
    expect(within(changed).getByText("Ada Admin")).toBeInTheDocument();
    expect(within(changed).getByText("Changed")).toBeInTheDocument();
    expect(within(changed).getByText("7")).toBeInTheDocument();
    expect(within(changed).getByRole("time")).toHaveAttribute("datetime", "2026-12-20T10:00:00Z");
    const added = history.getByRole("row", { name: "Added feature 8" });
    expect(within(added).getByText("Deleted user")).toBeInTheDocument();
    expect(history.getByRole("row", { name: "Deleted feature 9" })).toBeInTheDocument();
    expect(history.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("expands an edit to its changed attributes, before and after", async () => {
    renderHistory();
    const history = await card();
    const changed = await history.findByRole("row", { name: "Changed feature 7" });
    const toggle = within(changed).getByRole("button", { name: "Show changes" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const term = history.getByText("name", { selector: "dt" });
    expect(term.nextElementSibling).toHaveTextContent("Old → New");
    // An unchanged attribute is not listed, and the geometry did not change.
    expect(history.queryByText("population", { selector: "dt" })).not.toBeInTheDocument();
    expect(history.queryByText("Geometry changed")).not.toBeInTheDocument();

    await userEvent.click(
      within(history.getByRole("row", { name: "Added feature 8" })).getByRole("button", {
        name: "Show changes",
      }),
    );
    const added = history.getAllByText("name", { selector: "dt" })[1];
    expect(added?.nextElementSibling).toHaveTextContent("empty → Added");
    expect(history.getByText("Geometry changed")).toBeInTheDocument();
  });

  it("loads more by cursor", async () => {
    const { calls } = renderHistory({
      [`GET ${PATH}`]: ({ url }: { url: string }) => {
        const cursor = new URL(url, "http://localhost").searchParams.get("cursor");
        return cursor === "c2"
          ? { body: { edits: [edit({ id: "e4", featureId: "42" })], next: null } }
          : { body: { edits: FIRST, next: "c2" } };
      },
    });
    const history = await card();
    await userEvent.click(await history.findByRole("button", { name: "Load more" }));
    expect(await history.findByRole("row", { name: "Changed feature 42" })).toBeInTheDocument();
    expect(history.getByRole("row", { name: "Changed feature 7" })).toBeInTheDocument();
    expect(history.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    const urls = calls.map((call) => new URL(call.url, "http://localhost"));
    expect(urls[0]?.searchParams.get("limit")).toBe("50");
    expect(urls.some((url) => url.searchParams.get("cursor") === "c2")).toBe(true);
  });

  it("says when there are no edits", async () => {
    renderHistory({ [`GET ${PATH}`]: { body: { edits: [], next: null } } });
    expect(await (await card()).findByText("No edits yet.")).toBeInTheDocument();
  });

  it("shows an error when the history cannot be loaded", async () => {
    renderHistory({
      [`GET ${PATH}`]: { status: 500, body: { error: "internal", message: "Boom." } },
    });
    expect(await screen.findByText("The edit history could not be loaded")).toBeInTheDocument();
  });
});

describe("describeEdit", () => {
  it("lists every value of a deleted feature and the geometry", () => {
    const result = describeEdit({ before: feature(1, { a: 1, b: null }), after: null });
    expect(result.attributes).toEqual([{ name: "a", before: 1, after: null }]);
    expect(result.geometryChanged).toBe(true);
  });

  it("sees a moved geometry", () => {
    const result = describeEdit({
      before: feature(1, { a: 1 }, point(0, 0)),
      after: feature(1, { a: 1 }, point(0, 1)),
    });
    expect(result).toEqual({ attributes: [], geometryChanged: true });
  });
});
