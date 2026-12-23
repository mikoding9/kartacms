import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogueSettings, CatalogueSettingsUpdate } from "../api/types.ts";
import { findToast, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { CataloguePage, countsText } from "./CataloguePage.tsx";

const user = vi.hoisted(() => ({ canAdminister: true }));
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
  user.canAdminister = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const OFF: CatalogueSettings = {
  catalogue: { enabled: false, title: null, intro: null },
  publicCounts: { maps: 3, layers: 1 },
};

/** A PATCH that applies the update to `state` and answers it. */
function patchRoute(state: { current: CatalogueSettings }) {
  return ({ body }: { body: unknown }) => {
    const update = body as CatalogueSettingsUpdate;
    state.current = {
      ...state.current,
      catalogue: { ...state.current.catalogue, ...update },
    };
    return { body: state.current };
  };
}

function renderPage(routes: StubRoutes = {}, initial: CatalogueSettings = OFF) {
  const state = { current: initial };
  const stub = stubFetch({
    "GET /api/settings/catalogue": () => ({ body: state.current }),
    "PATCH /api/settings/catalogue": patchRoute(state),
    ...routes,
  });
  return { ...stub, state, ...renderAt("/settings/catalogue", <CataloguePage />) };
}

const patches = (calls: { method: string; body: unknown }[]) =>
  calls.filter((call) => call.method === "PATCH").map((call) => call.body);

describe("CataloguePage", () => {
  it("words the counts", () => {
    expect(countsText({ maps: 3, layers: 1 }, false)).toBe(
      "3 public maps and 1 public layer would be listed.",
    );
    expect(countsText({ maps: 1, layers: 0 }, true)).toBe(
      "1 public map and 0 public layers are listed.",
    );
  });

  it("shows the setting off, with what would be listed and no link", async () => {
    renderPage();
    const toggle = await screen.findByRole("switch", {
      name: "List public maps and layers at /explore",
    });
    expect(toggle).not.toBeChecked();
    expect(
      screen.getByText(/3 public maps and 1 public layer would be listed\./),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open the catalogue/ })).not.toBeInTheDocument();
  });

  it("turns the catalogue on at once and links to /explore", async () => {
    const { calls } = renderPage();
    const toggle = await screen.findByRole("switch", {
      name: "List public maps and layers at /explore",
    });
    await userEvent.click(toggle);
    expect(await screen.findByRole("link", { name: /Open the catalogue/ })).toHaveAttribute(
      "href",
      "/explore",
    );
    expect(toggle).toBeChecked();
    expect(patches(calls)).toEqual([{ enabled: true }]);
    expect(screen.getByText(/3 public maps and 1 public layer are listed\./)).toBeInTheDocument();
  });

  it("saves the title and intro, with empty meaning none", async () => {
    const { calls } = renderPage(
      {},
      { ...OFF, catalogue: { enabled: true, title: "Open data", intro: null } },
    );
    const title = await screen.findByLabelText("Title");
    expect(title).toHaveValue("Open data");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await userEvent.clear(title);
    await userEvent.type(screen.getByLabelText("Intro"), "  Maps of the city.  ");
    await userEvent.click(save);
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ title: null, intro: "Maps of the city." }]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("refuses a title over 100 characters before sending", async () => {
    const { calls } = renderPage();
    const title = await screen.findByLabelText("Title");
    await userEvent.click(title);
    await userEvent.paste("x".repeat(101));
    expect(screen.getByText("At most 100 characters.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(patches(calls)).toEqual([]);
  });

  it("shows a refused switch", async () => {
    renderPage({
      "PATCH /api/settings/catalogue": {
        status: 500,
        body: { error: "internal", message: "Try again later." },
      },
    });
    await userEvent.click(
      await screen.findByRole("switch", { name: "List public maps and layers at /explore" }),
    );
    expect(await findToast("Try again later.")).toBeInTheDocument();
    expect(screen.getByRole("switch")).not.toBeChecked();
  });

  it("is for admins only", () => {
    user.canAdminister = false;
    const { calls } = renderPage();
    expect(screen.getByText("Only administrators manage the catalogue.")).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
});
