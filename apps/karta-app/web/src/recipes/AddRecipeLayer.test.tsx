import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { AddRecipeLayer } from "./AddRecipeLayer.tsx";
import { checkRoute, DISTRICTS, FLOODS, LAYERS, MADE, SCHOOLS } from "./fixtures.ts";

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

const JOB = "job-1";
const job = (overrides: Record<string, unknown> = {}) => ({
  id: JOB,
  type: "recipe_run",
  status: "running",
  progress: null,
  layerId: null,
  layerIds: [],
  error: null,
  result: null,
  createdAt: "2026-12-29T10:00:00Z",
  startedAt: "2026-12-29T10:00:01Z",
  finishedAt: null,
  ...overrides,
});

const NEAR = {
  version: 1,
  source: SCHOOLS.id,
  steps: [{ tool: "select", layer: FLOODS.id, relation: "near", distance: 2000, keep: "matching" }],
};

beforeEach(() => vi.stubGlobal("EventSource", undefined));
afterEach(() => vi.unstubAllGlobals());

function setup(routes: StubRoutes = {}, layers = LAYERS) {
  const stub = stubFetch({
    "GET /api/layers": { body: { layers, total: layers.length } },
    "GET /api/teams": { body: { teams: [] } },
    "POST /api/recipes/check": checkRoute,
    ...routes,
  });
  return { ...stub, ...renderAt("/layers/new", <AddRecipeLayer />) };
}

const box = (name: string) => screen.findByRole("combobox", { name });
const press = async (name: string | RegExp) =>
  userEvent.click(await screen.findByRole("button", { name }));
const step = (name: RegExp) => screen.getByRole("region", { name });
/** The steps in order, by what they do. */
const steps = () =>
  within(screen.getByRole("list", { name: "Steps" }))
    .getAllByRole("heading", { level: 3 })
    .map((heading) => heading.textContent?.replace(/^Step \d+: /, ""));

/** "Schools within 2 km of a flood zone", as a person puts it together. */
async function schoolsNearFloods() {
  await chooseOption(await box("Layer"), "Schools");
  await press(/^Select by place/);
  await userEvent.type(screen.getByRole("textbox", { name: "Distance" }), "2");
  await chooseOption(await box("Compared with"), "Flood zones");
}

describe("a layer from other layers (D-253)", () => {
  it("makes schools within 2 km of a flood zone, and opens the layer", async () => {
    let current = job();
    const { calls, current: at } = setup({
      "POST /api/recipes": { status: 202, body: { job: job({ status: "queued" }) } },
      [`GET /api/jobs/${JOB}`]: () => ({ body: { job: current } }),
    });
    await schoolsNearFloods();
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue(
      "Schools within 2 km of Flood zones",
    );
    expect(screen.getByText("Schools within 2 km of Flood zones.")).toBeInTheDocument();
    await press("Create layer");
    expect(await screen.findByText(/Making the layer/)).toBeInTheDocument();
    expect(calls.find((call) => call.path === "/api/recipes")?.body).toEqual({
      title: "Schools within 2 km of Flood zones",
      recipe: NEAR,
      follow: true,
    });
    current = job({ status: "succeeded", layerId: MADE.id, layerIds: [MADE.id] });
    await waitFor(() => expect(at()).toBe(`/layers/${MADE.id}`), { timeout: 8000 });
  }, 15000);

  it("says that the team reads and exports the layer, and doesn't edit it", async () => {
    const team = { id: "t1", name: "Planning", description: null, canMakePublic: false };
    setup({ "GET /api/teams": { body: { teams: [team] } } });
    await chooseOption(await box("Layer"), "Schools");
    expect(
      await screen.findByText(
        /^The team reads and exports the new layer, and its publishers manage it\./,
      ),
    ).toBeInTheDocument();
  });

  it("offers only layers that can be used", async () => {
    const extra = [
      makeLayer({ id: "r", title: "Photo", kind: "raster", canExport: true }),
      makeLayer({ id: "s", title: "Secret rows", hasRowRules: true, canExport: true }),
    ];
    setup({}, [...LAYERS, ...extra]);
    await userEvent.click(await box("Layer"));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Districts",
      "Flood zones",
      "Schools",
    ]);
  });

  it("takes metres too, and says the distance so", async () => {
    setup();
    await schoolsNearFloods();
    await chooseOption(await box("Unit"), "m");
    expect(screen.getByText("Schools within 2 m of Flood zones.")).toBeInTheDocument();
  });

  it("says what is missing beside its step, only once asked, and keeps what was entered", async () => {
    const { calls } = setup();
    await chooseOption(await box("Layer"), "Schools");
    await press(/^Select by place/);
    await chooseOption(await box("Compared with"), "Flood zones");
    expect(screen.queryByText("Enter a distance.")).toBeNull();
    await press("Create layer");
    expect(within(step(/Select by place/)).getByText("Enter a distance.")).toBeInTheDocument();
    expect(await box("Compared with")).toHaveTextContent("Flood zones");
    expect(calls.some((call) => call.path === "/api/recipes")).toBe(false);
  });

  it("shows the fields that come out, and a name that is taken beside its field", async () => {
    setup();
    await chooseOption(await box("Layer"), "Schools");
    await press(/^Join/);
    await chooseOption(await box("From the layer"), "Districts");
    await chooseOption(await box("From which field, field 1"), "name");
    const name = screen.getByRole("textbox", { name: "Name of field 1" });
    expect(name).toHaveValue("districts_name");
    expect(within(step(/What you get/)).getByText("districts_name")).toBeInTheDocument();
    await userEvent.clear(name);
    await userEvent.type(name, "name");
    expect(within(step(/Join/)).getByRole("alert")).toHaveTextContent(/already a field called/);
    expect(name).toHaveAttribute("aria-invalid", "true");
  });

  it("adds a step in between, moves steps by button and by key, and removes them", async () => {
    setup();
    await schoolsNearFloods();
    await press("Add step");
    await press(/^Dissolve/);
    expect(steps()).toEqual(["Select by place", "Dissolve"]);
    await press("Add a step between 1 and 2");
    await press(/^Buffer/);
    expect(steps()).toEqual(["Select by place", "Buffer", "Dissolve"]);

    await press("Move step 3 up");
    expect(steps()).toEqual(["Select by place", "Dissolve", "Buffer"]);
    screen.getByRole("heading", { name: /Buffer/ }).focus();
    await userEvent.keyboard("{Alt>}{ArrowUp}{ArrowUp}{/Alt}");
    expect(steps()).toEqual(["Buffer", "Select by place", "Dissolve"]);
    // What was entered moves along.
    expect(await box("Compared with")).toHaveTextContent("Flood zones");

    await press("Remove step 1");
    expect(steps()).toEqual(["Select by place", "Dissolve"]);
  });

  it("puts the server's refusal beside its step", async () => {
    setup({
      "POST /api/recipes": {
        status: 422,
        body: {
          error: "invalid_recipe",
          message: "Step 1: A team has a row rule on this layer.",
          problems: [{ step: 1, path: "layer", message: "A team has a row rule on this layer." }],
        },
      },
    });
    await schoolsNearFloods();
    await press("Create layer");
    expect(
      await within(step(/Select by place/)).findByText("A team has a row rule on this layer."),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Distance" })).toHaveValue("2");
  });

  it("gives the form back as it was when the job fails", async () => {
    setup({
      "POST /api/recipes": { status: 202, body: { job: job() } },
      [`GET /api/jobs/${JOB}`]: {
        body: { job: job({ status: "failed", error: "Step 1 (select): it took too long." }) },
      },
    });
    await schoolsNearFloods();
    await press("Create layer");
    expect(await screen.findByText("Step 1 (select): it took too long.")).toBeInTheDocument();
    expect(await box("Compared with")).toHaveTextContent("Flood zones");
    expect(await screen.findByRole("button", { name: "Create layer" })).toBeEnabled();
  });

  it("keeps a typed title when the recipe changes", async () => {
    setup();
    await schoolsNearFloods();
    const title = screen.getByRole("textbox", { name: "Title" });
    await userEvent.clear(title);
    await userEvent.type(title, "At risk");
    await userEvent.click(screen.getByRole("checkbox", { name: /Turn it around/ }));
    expect(title).toHaveValue("At risk");
  });

  it("says what is needed when there is no layer to start from", async () => {
    setup({}, []);
    expect(await screen.findByText("No layers to start from")).toBeInTheDocument();
  });

  it("offers only areas to cut with", async () => {
    setup();
    await chooseOption(await box("Layer"), "Districts");
    await press(/^Clip/);
    const boxes = screen.getAllByRole("combobox");
    await userEvent.click(boxes[1] as HTMLElement);
    const names = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(names).toContain(FLOODS.title);
    expect(names).not.toContain(SCHOOLS.title);
    expect(names).toContain(DISTRICTS.title);
  });
});
