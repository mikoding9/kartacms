import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { EditHistory } from "./EditHistory.tsx";
import { describeEdit, type FeatureEdit } from "./edits.ts";

afterEach(() => vi.unstubAllGlobals());

const LAYER = { id: "l1", canEdit: true, mode: "live" as const };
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
    key: null,
    createdAt: "2026-12-20T10:00:00Z",
    before: feature(7, { name: "Old", population: 10 }),
    after: feature(7, { name: "New", population: 10 }),
    restoreBlock: null,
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

function renderHistory(routes = {}, layer: Partial<typeof LAYER> = {}) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { edits: FIRST, next: null } },
    ...routes,
  });
  renderAt("/layers/l1", <EditHistory layer={{ ...LAYER, ...layer }} />);
  return stub;
}

const card = async () => within(await screen.findByRole("region", { name: "Edit history" }));

describe("Edit history", () => {
  it("names the API key beside the person, only where there was one", async () => {
    const keyed = edit({ key: { name: "Nightly", prefix: "abcdefghij" } });
    renderHistory({ [`GET ${PATH}`]: { body: { edits: [keyed, FIRST[1]], next: null } } });
    const history = await card();
    const row = await history.findByRole("row", { name: "Changed feature 7" });
    expect(within(row).getByText("Ada Admin")).toBeInTheDocument();
    expect(row).toHaveTextContent("with key “Nightly” karta_abcdefghij_…");
    expect(history.getByRole("row", { name: "Added feature 8" })).not.toHaveTextContent("key");
  });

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

  describe("restore (D-181)", () => {
    const RESTORE = "/api/layers/l1/edits/e1/restore";
    const PLAN = { featureId: "7", action: "update", laterEdits: 2, leftOut: ["area"], etag: "t1" };
    const open = async (name = "Changed feature 7") => {
      const row = await (await card()).findByRole("row", { name });
      await userEvent.click(within(row).getByRole("button", { name: "Restore" }));
      return within(await screen.findByRole("alertdialog"));
    };
    const headersOf = (stub: ReturnType<typeof stubFetch>) => {
      const index = stub.calls.findIndex((call) => call.method === "POST");
      return stub.fetchMock.mock.calls[index]?.[1]?.headers as Record<string, string>;
    };

    it("says what goes with it, restores what was seen, and loads the history again", async () => {
      const stub = renderHistory({
        [`GET ${RESTORE}`]: { body: PLAN },
        [`POST ${RESTORE}`]: { body: { item: null, revision: 5, leftOut: ["area"] } },
      });
      const dialog = await open();
      expect(
        await dialog.findByText("2 later edits of this feature are undone with it."),
      ).toBeInTheDocument();
      expect(dialog.getByText(/^Left out/)).toHaveTextContent("area");
      const before = stub.calls.filter((call) => call.path === PATH).length;
      await userEvent.click(dialog.getByRole("button", { name: "Restore" }));
      expect(await screen.findByText("Restored. Left out: area.")).toBeInTheDocument();
      expect(headersOf(stub)["If-Match"]).toBe('"t1"');
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(stub.calls.filter((call) => call.path === PATH).length).toBeGreaterThan(before);
    });

    it("says a deleted feature comes back, and asks that it is still gone", async () => {
      const path = "/api/layers/l1/edits/e3/restore";
      const stub = renderHistory({
        [`GET ${path}`]: {
          body: { featureId: "9", action: "insert", laterEdits: 0, leftOut: [], etag: null },
        },
        [`POST ${path}`]: { body: { item: null, revision: 5, leftOut: [] } },
      });
      const dialog = await open("Deleted feature 9");
      expect(await dialog.findByText(/comes back with its id/)).toBeInTheDocument();
      expect(dialog.queryByText(/later edit/)).not.toBeInTheDocument();
      await userEvent.click(dialog.getByRole("button", { name: "Restore" }));
      expect(await screen.findByText("Restored.")).toBeInTheDocument();
      expect(headersOf(stub)["If-None-Match"]).toBe("*");
      expect(headersOf(stub)["If-Match"]).toBeUndefined();
    });

    it("says that undoing an addition removes the feature", async () => {
      renderHistory({
        "GET /api/layers/l1/edits/e2/restore": {
          body: { featureId: "8", action: "delete", laterEdits: 1, leftOut: [], etag: "t" },
        },
      });
      const dialog = await open("Added feature 8");
      expect(await dialog.findByText(/going back removes it/)).toBeInTheDocument();
      expect(
        dialog.getByText("1 later edit of this feature is undone with it."),
      ).toBeInTheDocument();
      expect(dialog.getByRole("button", { name: "Remove feature" })).toBeEnabled();
    });

    it("looks again when someone changed the feature meanwhile", async () => {
      let plans = 0;
      renderHistory({
        [`GET ${RESTORE}`]: () => {
          plans += 1;
          return { body: { ...PLAN, laterEdits: plans + 1, etag: `t${plans}` } };
        },
        [`POST ${RESTORE}`]: {
          status: 412,
          body: { error: "edit_conflict", message: "Changed.", current: null },
        },
      });
      const dialog = await open();
      await dialog.findByText(/^2 later edits/);
      await userEvent.click(dialog.getByRole("button", { name: "Restore" }));
      expect(await dialog.findByText(/Someone changed this feature/)).toBeInTheDocument();
      expect(await dialog.findByText(/^3 later edits/)).toBeInTheDocument();
      expect(dialog.getByRole("button", { name: "Restore" })).toBeEnabled();
    });

    it("says why it can't, and offers only Cancel", async () => {
      renderHistory({
        [`GET ${RESTORE}`]: {
          status: 409,
          body: { error: "nothing_to_restore", message: "The feature is already as it was." },
        },
      });
      const dialog = await open();
      expect(await dialog.findByText("The feature is already as it was.")).toBeInTheDocument();
      expect(dialog.getByRole("button", { name: "Restore" })).toBeDisabled();
    });

    it("isn't offered for replaced data, or without write", async () => {
      renderHistory({
        [`GET ${PATH}`]: {
          body: {
            edits: [
              edit({ restoreBlock: "data_replaced" }),
              edit({ id: "old", featureId: "6", restoreBlock: "edit_too_old" }),
            ],
            next: null,
          },
        },
      });
      const row = await (await card()).findByRole("row", { name: "Changed feature 7" });
      expect(within(row).queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();
      await userEvent.click(within(row).getByRole("button", { name: "Show changes" }));
      expect(screen.getByText(/data was replaced after this edit/)).toBeInTheDocument();
      const old = screen.getByRole("row", { name: "Changed feature 6" });
      expect(within(old).queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();
      await userEvent.click(within(old).getByRole("button", { name: "Show changes" }));
      expect(
        screen.getByText("This edit was made before edits could be restored."),
      ).toBeInTheDocument();
    });

    it("isn't offered to who can't edit the layer", async () => {
      renderHistory({}, { canEdit: false });
      await (await card()).findByRole("row", { name: "Changed feature 7" });
      expect(screen.queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();
    });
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
