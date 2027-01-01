/** The layer page of a made layer and of its sources (D-253). */
import { readRecipeFile } from "@karta/job-types/recipe-file";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Layer } from "../api/types.ts";
import { LayerDetailPage, type LayerTab } from "../layers/LayerDetailPage.tsx";
import { findToast, renderAt, type StubRoutes, stubFetch, UNMANAGED } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import type { LayerRecipe } from "./api.ts";
import { FLOODS, LAYERS, layerRecipe, MADE, madeSchedule, SCHOOLS } from "./fixtures.ts";

vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: "admin",
    abilities: ["administer", "manage_layers", "edit_features"],
    teams: [],
  }),
}));
vi.mock("../map/LayerMap.tsx", () => ({ LayerMap: () => <div data-testid="layer-map" /> }));

beforeEach(() => vi.stubGlobal("EventSource", undefined));
afterEach(() => vi.unstubAllGlobals());

function open(layer: Layer, routes: StubRoutes = {}, tab: LayerTab = "overview") {
  const path = `/api/layers/${layer.id}`;
  const stub = stubFetch({
    [`GET ${path}`]: { body: { layer } },
    [`GET ${path}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
    [`GET ${path}/made-layers`]: { body: { layers: [] } },
    [`GET ${path}/recipe`]: { body: layerRecipe() },
    [`GET ${path}/schedule`]: {
      body: { schedule: layer.hasRecipe ? madeSchedule() : null },
    },
    [`GET ${path}/edits`]: { body: { edits: [], next: null } },
    ...routes,
  });
  const page = renderAt(`/layers/${layer.id}`, <LayerDetailPage id={layer.id} tab={tab} />);
  return { ...stub, ...page };
}
const PATH = `/api/layers/${MADE.id}`;
const withRecipe = (overrides: Partial<LayerRecipe>, routes: StubRoutes = {}) =>
  open(MADE, { [`GET ${PATH}/recipe`]: { body: layerRecipe(overrides) }, ...routes });
const madeFrom = async () => {
  await screen.findByRole("list", { name: "Source layers" });
  return screen.getByRole("region", { name: "Made from" });
};
const menu = async (name: string) => {
  await userEvent.click(await screen.findByRole("button", { name: "Recipe actions" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
};
const changed = layerRecipe().sources.map((source) =>
  source.id === FLOODS.id ? { ...source, current: false } : source,
);

describe("Made from (D-253)", () => {
  it("says what it is made from, step by step, and that it is up to date", async () => {
    open(MADE);
    const section = await madeFrom();
    expect(section).toHaveTextContent(
      "Schools within 2 km of Flood zones, then with the name of the Districts feature around each.",
    );
    expect(within(section).getByText("Up to date")).toBeInTheDocument();
    expect(section).toHaveTextContent("Only those within 2 km of Flood zones (97 features)");
    expect(within(section).getByRole("link", { name: "Schools" })).toHaveAttribute(
      "href",
      `/layers/${SCHOOLS.id}`,
    );
  });

  it("doesn't say that a layer made once has never run", async () => {
    open(MADE, {
      [`GET ${PATH}/schedule`]: {
        body: { schedule: { ...madeSchedule(), lastStatus: null, lastRunAt: null, jobId: null } },
      },
    });
    expect(await madeFrom()).toHaveTextContent("Not made again yet");
  });

  it("says which source changed, and that it follows", async () => {
    withRecipe({ current: false, sources: changed });
    const section = await madeFrom();
    expect(within(section).getByText("Not up to date")).toBeInTheDocument();
    expect(within(section).getByText("Changed since").closest("li")).toHaveTextContent(
      "Flood zones",
    );
    expect(section).toHaveTextContent("made again by itself, at most once every 10 minutes");
  });

  it.each([
    ["it doesn't follow", { follow: false }, madeSchedule()],
    ["it is paused", {}, madeSchedule({ enabled: false })],
  ])("says to press Run now when %s", async (_, recipe, schedule) => {
    withRecipe(
      { current: false, sources: changed, ...recipe },
      { [`GET ${PATH}/schedule`]: { body: { schedule } } },
    );
    const section = await madeFrom();
    await waitFor(() => expect(section).toHaveTextContent("Press Run now to make the layer again"));
  });

  it.each([
    ["row_rule", /has a row rule now/, /ask an admin to take the rule off/],
    ["source_gone", /was deleted/, /use another layer, or keep the layer as it is/],
    ["no_access", /can no longer export/, /Someone who can export them can press Run now/],
    ["tool_gone", /isn't installed any more/, /do without it, or ask whoever runs/],
    ["tool_changed", /doesn't fit it any more/, /fill in the step of that tool again/],
  ] as const)("says why it stopped (%s) and what to do", async (stopped, why, what) => {
    withRecipe({ stopped, current: false });
    const section = await madeFrom();
    expect(section).toHaveTextContent("It is no longer made again by itself");
    expect(section).toHaveTextContent(why);
    expect(section).toHaveTextContent(what);
    expect(section).toHaveTextContent("The layer keeps the data it has.");
    expect(section).not.toHaveTextContent("made again by itself, at most");
  });

  it("tells what a tool was given and reported, folded, and as text only", async () => {
    withRecipe({
      usedTools: [
        {
          step: 1,
          name: "available-land",
          version: "0.1.0",
          image: null,
          manifestHash: "",
          params: { technology: "solar" },
          inputs: {
            regions_2: FLOODS.id,
            excluded_areas: null,
          },
          used: { mw_per_km2: 4.6, classes: [20, 30], exact: false },
          notes: ["<b>See</b> [this](https://example.org)"],
        },
      ],
    });
    const section = await madeFrom();
    expect(section).not.toHaveTextContent("Reported by the tool");
    await userEvent.click(
      within(section).getByRole("button", { name: "Step 1: available-land 0.1.0" }),
    );
    expect(section).toHaveTextContent("regions_2Flood zones");
    expect(section).toHaveTextContent("excluded_areasNot given");
    expect(section).toHaveTextContent("technologysolar");
    expect(section).toHaveTextContent("Reported by the tool");
    expect(section).toHaveTextContent("classes20, 30");
    expect(section).toHaveTextContent("exactNo");
    expect(within(section).getByText("<b>See</b> [this](https://example.org)")).toBeInTheDocument();
  });

  it("names only the tool and its version when a layer is hidden", async () => {
    const hidden = "00000000-0000-4000-8000-000000000001";
    withRecipe({
      sources: [{ id: hidden, title: null, readable: false, current: true }],
      usedTools: [
        {
          step: 1,
          name: "available-land",
          version: "0.1.0",
          image: null,
          manifestHash: "",
          params: {},
          inputs: { landcover: hidden },
          used: {},
          notes: [],
        },
      ],
    });
    const section = await madeFrom();
    expect(section).toHaveTextContent("Step 1: available-land 0.1.0");
    expect(within(section).queryByRole("button", { name: /^Step 1/ })).not.toBeInTheDocument();
  });

  it("saves the recipe as a file with names for its layers", async () => {
    let saved: Blob | undefined;
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => {
          saved = blob;
          return "blob:x";
        },
        revokeObjectURL: () => {},
      }),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    withRecipe(
      {},
      {
        "GET /api/layers": { body: { layers: LAYERS } },
        "GET /api/tools": { body: { tools: [] } },
      },
    );
    await madeFrom();
    await menu("Save as a file…");
    expect(await screen.findByText(/The file does tell the titles of the layers/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Save file" }));
    expect(click).toHaveBeenCalledOnce();
    const text = (await saved?.text()) ?? "";
    expect(text).not.toContain(SCHOOLS.id);
    const { file } = readRecipeFile(text);
    expect(file?.title).toBe(MADE.title);
    expect(
      file?.layers.map((item) => [item.title, item.fields.map((field) => field.name)]),
    ).toEqual([
      ["Schools", []],
      ["Flood zones", []],
      ["Districts", ["name"]],
    ]);
    click.mockRestore();
  });

  it("doesn't save a recipe with a layer that the reader can't export", async () => {
    withRecipe(
      {},
      {
        "GET /api/layers": { body: { layers: [SCHOOLS] } },
        "GET /api/tools": { body: { tools: [] } },
      },
    );
    await madeFrom();
    await menu("Save as a file…");
    expect(await screen.findByText(/Only someone who may export every layer/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Save file" })).toBeDisabled();
  });

  it("doesn't name a source that can't be opened, and says which was deleted", async () => {
    withRecipe({
      current: false,
      sources: [
        ...layerRecipe().sources.slice(0, 1),
        { id: FLOODS.id, title: "Flood zones", readable: false, current: false },
        { id: "00000000-0000-4000-8000-000000000001", title: null, readable: false, current: true },
      ],
    });
    const list = within(await madeFrom()).getByRole("list", { name: "Source layers" });
    expect(within(list).getAllByRole("listitem")[1]).toHaveTextContent("Flood zonesDeleted");
    expect(within(list).getAllByRole("listitem")[2]).toHaveTextContent("A layer you can't open");
    expect(within(list).getAllByRole("link")).toHaveLength(1);
  });

  it("runs now", async () => {
    let schedule = madeSchedule();
    const { calls } = open(MADE, {
      [`GET ${PATH}/schedule`]: () => ({ body: { schedule } }),
      [`POST ${PATH}/recipe/run`]: () => {
        schedule = madeSchedule({ lastStatus: "running" });
        return { status: 202, body: layerRecipe() };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Run now" }));
    expect(await findToast(/keeps its data until that is done/)).toBeInTheDocument();
    expect(await screen.findByText(/Running now/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
    expect(calls.some((call) => call.path === `${PATH}/recipe/run`)).toBe(true);
  });

  it("keeps on screen why it can't run now", async () => {
    const message = "This layer was made again several times. Wait some minutes, then try again.";
    open(MADE, {
      [`POST ${PATH}/recipe/run`]: { status: 409, body: { error: "made_too_often", message } },
    });
    const section = await madeFrom();
    await userEvent.click(within(section).getByRole("button", { name: "Run now" }));
    expect(await within(section).findByRole("alert")).toHaveTextContent(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
  });

  it("shows the error of the last run", async () => {
    open(MADE, {
      [`GET ${PATH}/schedule`]: {
        body: {
          schedule: madeSchedule({
            lastStatus: "failed",
            failures: 1,
            lastRunAt: "2026-12-29T09:00:00Z",
            lastError: "Step 2 (join): it took too long.",
          }),
        },
      },
    });
    expect(await screen.findByText("Step 2 (join): it took too long.")).toBeInTheDocument();
    expect(screen.getByText("The layer keeps the data it had.")).toBeInTheDocument();
  });

  it("sets times without an address", async () => {
    const { calls } = open(MADE, {
      [`PUT ${PATH}/schedule`]: { body: { schedule: madeSchedule({ every: "day" }) } },
    });
    await madeFrom();
    await menu("Set times…");
    const dialog = await screen.findByRole("dialog", { name: "Set times" });
    expect(within(dialog).queryByLabelText("Address")).toBeNull();
    await chooseOption(within(dialog).getByRole("combobox", { name: "How often" }), "Every day");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const body = calls.find((call) => call.method === "PUT")?.body;
      expect(body).toMatchObject({ every: "day", enabled: true });
      expect(body).not.toHaveProperty("url", expect.any(String));
    });
  });

  it("keeps the layer as it is only after saying what is lost", async () => {
    const { calls } = open(MADE, { [`DELETE ${PATH}/recipe`]: { status: 204 } });
    await madeFrom();
    await menu("Keep as it is…");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("The recipe is lost, and can't be brought back.");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep as it is" }));
    expect(await findToast("The layer is an ordinary layer now.")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  it("tells who doesn't manage it only that it is made from others", async () => {
    const { calls } = open({ ...MADE, ...UNMANAGED });
    expect(await screen.findByText(/Whoever manages it can see which/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
    expect(calls.some((call) => call.path.endsWith("/recipe"))).toBe(false);
  });
});

describe("what a made layer refuses", () => {
  it("offers no other data, address, refresh or files", async () => {
    open(MADE);
    await madeFrom();
    expect(screen.queryByRole("button", { name: "Replace data…" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Keep up to date" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Photos and files" })).toBeNull();
    expect(screen.getByRole("region", { name: "Source" })).toHaveTextContent("Other layers");
  });

  it("says that the recipe decides the fields", async () => {
    open(MADE, {}, "fields");
    expect(await screen.findByText(/The recipe decides which fields there are/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Add field" })).toBeNull();
  });
});

describe("a source layer", () => {
  const path = `/api/layers/${SCHOOLS.id}`;
  const made = { id: MADE.id, slug: MADE.slug, title: MADE.title };

  it("lists the layers made from it, and names them before it is deleted", async () => {
    open(SCHOOLS, { [`GET ${path}/made-layers`]: { body: { layers: [made] } } });
    const list = await screen.findByRole("list", { name: "Layers made from this one" });
    expect(within(list).getByRole("link", { name: MADE.title })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        `This layer is made from it. It keeps its data, and is no longer made again: ${MADE.title}.`,
      ),
    );
  });

  it("says nothing of it when there are none", async () => {
    const { calls } = open(SCHOOLS);
    await waitFor(() => expect(calls.some((c) => c.path === `${path}/made-layers`)).toBe(true));
    expect(screen.queryByText("Layers made from this one")).toBeNull();
  });
});
