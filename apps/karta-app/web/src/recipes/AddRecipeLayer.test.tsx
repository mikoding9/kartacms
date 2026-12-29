import type { ToolManifest } from "@karta/job-types/tool";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { AddRecipeLayer } from "./AddRecipeLayer.tsx";
import {
  checkRoute,
  DISTRICTS,
  ELEVATION,
  FLOODS,
  installed,
  LAND_TOOL,
  LANDCOVER,
  LAYERS,
  MADE,
  RASTERS,
  SCHOOLS,
} from "./fixtures.ts";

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
    "GET /api/tools": { body: { tools: [] } },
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

  it("says what the installation uses, where a made layer counts for a limit (D-263)", async () => {
    setup({
      "GET /api/me/storage": {
        body: {
          used: 0,
          unused: 0,
          unusedDays: null,
          limit: null,
          installation: { used: 500, limit: 1000 },
        },
      },
    });
    await chooseOption(await box("Layer"), "Schools");
    expect(await screen.findByText("The installation uses 500 B of 1000 B.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "The new layer counts for the installation's storage: its table with its indexes, about 40 KB at the least.",
      ),
    ).toBeInTheDocument();
  });

  it("names what a made layer counts for: both limits, or the person's own (D-263)", async () => {
    const body = { used: 10, unused: 0, unusedDays: null, limit: 100 };
    const first = setup({
      "GET /api/me/storage": { body: { ...body, installation: { used: 500, limit: 1000 } } },
    });
    await chooseOption(await box("Layer"), "Schools");
    expect(
      await screen.findByText(/^The new layer counts for both: its table/),
    ).toBeInTheDocument();
    first.unmount();
    setup({ "GET /api/me/storage": { body } });
    await chooseOption(await box("Layer"), "Schools");
    expect(
      await screen.findByText(/^The new layer counts for your storage: its table/),
    ).toBeInTheDocument();
  });

  it("says nothing of storage where there is no limit", async () => {
    setup({
      "GET /api/me/storage": { body: { used: 0, unused: 0, unusedDays: null, limit: null } },
    });
    await chooseOption(await box("Layer"), "Schools");
    await screen.findByRole("button", { name: "Create layer" });
    expect(screen.queryByText(/The new layer counts for/)).toBeNull();
  });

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

const EVERYTHING = [...LAYERS, ...RASTERS];
const TOOLS: StubRoutes = { "GET /api/tools": { body: { tools: [installed()] } } };
/** What was sent to make the layer. */
const sent = (calls: { path: string; method: string; body: unknown }[]) =>
  calls.find((call) => call.path === "/api/recipes")?.body as { title: string; recipe: unknown };
const created: StubRoutes = {
  "POST /api/recipes": { status: 202, body: { job: job() } },
  [`GET /api/jobs/${JOB}`]: { body: { job: job() } },
};

describe("a raster in a recipe (D-261)", () => {
  it("makes areas by steepness, and offers only the steps that fit", async () => {
    const { calls } = setup(created, EVERYTHING);
    await userEvent.click(await box("Layer"));
    // Class codes are nothing to calculate with.
    expect(screen.queryByRole("option", { name: /Land cover/ })).toBeNull();
    await userEvent.click(await screen.findByRole("option", { name: "Elevation (raster)" }));
    expect(screen.queryByRole("button", { name: /^Filter/ })).toBeNull();
    await press(/^Steepness \(slope\)/);
    expect(screen.getByText(/Add a step that makes lines or areas/)).toBeInTheDocument();
    await press("Add step");
    await press(/^Areas or lines by value/);
    await userEvent.type(screen.getByRole("textbox", { name: "Values" }), "10");
    expect(within(step(/What you get/)).getByText("level_max")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a step between 1 and 2" })).toBeDisabled();
    await press("Create layer");
    await waitFor(() => expect(sent(calls)).toBeDefined());
    expect(sent(calls)).toMatchObject({
      title: "Steepness of Elevation as areas split at 10",
      recipe: {
        version: 1,
        source: ELEVATION.id,
        steps: [
          { tool: "slope", unit: "degree" },
          { tool: "contours", levels: [10], as: "areas" },
        ],
      },
    });
  });

  it("adds numbers of a raster to areas, with names proposed", async () => {
    const { calls } = setup(created, EVERYTHING);
    await chooseOption(await box("Layer"), "Districts");
    await press(/^Numbers from a raster/);
    await chooseOption(await box("Raster"), "Elevation");
    await chooseOption(await box("Measure"), "Steepness in degrees, from its heights");
    await press("Add number");
    expect(screen.getByRole("textbox", { name: "Name of field 1" })).toHaveValue(
      "elevation_slope_mean",
    );
    expect(screen.getByRole("textbox", { name: "Name of field 2" })).toHaveValue(
      "elevation_slope_min",
    );
    await press("Create layer");
    await waitFor(() => expect(sent(calls)).toBeDefined());
    expect(sent(calls).recipe).toMatchObject({
      steps: [
        {
          tool: "zonal",
          layer: ELEVATION.id,
          measure: "slope_degree",
          stats: [
            { op: "mean", as: "elevation_slope_mean" },
            { op: "min", as: "elevation_slope_min" },
          ],
        },
      ],
    });
  });
});

describe("an installed tool in a recipe (D-260)", () => {
  it("isn't mentioned where none is installed", async () => {
    setup({}, EVERYTHING);
    await chooseOption(await box("Layer"), "Districts");
    expect(await screen.findByRole("button", { name: /^Clip/ })).toBeInTheDocument();
    expect(screen.queryByText("Experimental")).toBeNull();
    expect(screen.queryByText(/tool/i)).toBeNull();
  });

  it("is filled in from its manifest, with mistakes beside their fields", async () => {
    const { calls } = setup({ ...TOOLS, ...created }, EVERYTHING);
    await chooseOption(await box("Layer"), "Districts");
    await press(/^Available land for wind or solar Experimental/);
    const card = () => within(step(/Available land/));
    expect(card().getByText(/Without it: Protected areas count as available/)).toBeInTheDocument();
    await press("Create layer");
    expect(card().getByText("Choose a layer.")).toBeInTheDocument();
    expect(card().getByText("Choose a field.")).toBeInTheDocument();

    await chooseOption(await box("Land cover"), LANDCOVER.title);
    await chooseOption(await box("Technology"), "solar");
    await userEvent.click(await box("Field that names a region"));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "name",
      "population",
    ]);
    await userEvent.click(screen.getByRole("option", { name: "name" }));

    await press("More settings");
    expect(card().getByText("Default: 50.")).toBeInTheDocument();
    const classes = screen.getByRole("textbox", { name: "Settlement classes" });
    await userEvent.type(classes, "50, 300");
    expect(card().getByText("Must be at most 255.")).toBeInTheDocument();
    await userEvent.clear(classes);
    await userEvent.type(classes, "50, 60");
    expect(card().queryByText("Must be at most 255.")).toBeNull();

    expect(within(step(/What you get/)).getByText("Installable at most (MW)")).toBeInTheDocument();
    await press("Create layer");
    await waitFor(() => expect(sent(calls)).toBeDefined());
    expect(sent(calls)).toMatchObject({
      title: "Available land for wind or solar: Districts",
      recipe: {
        steps: [
          {
            tool: "custom",
            name: "available-land",
            inputs: { landcover: LANDCOVER.id },
            params: { technology: "solar", region_field: "name", settlement_classes: [50, 60] },
          },
        ],
      },
    });
  });

  it("offers the fields of the layer that was chosen, and forgets those of another", async () => {
    setup(TOOLS, EVERYTHING);
    await chooseOption(await box("Layer"), "Districts");
    await press(/^Available land/);
    await press("More settings");
    expect(screen.getByText("Choose the layer first.")).toBeInTheDocument();
    await chooseOption(await box("Excluded areas (optional)"), "Flood zones");
    await chooseOption(await box("Field that names an excluded area"), "risk");
    await chooseOption(await box("Excluded areas (optional)"), "Districts");
    expect(await box("Field that names an excluded area")).toHaveTextContent("None");
  });
});

describe("a field setting with a default (D-260)", () => {
  const LABEL = "Field that names an excluded area";
  const withDefault = (field: string): StubRoutes => {
    const { params } = LAND_TOOL;
    const manifest: ToolManifest = {
      ...LAND_TOOL,
      params: {
        ...params,
        properties: {
          ...params.properties,
          excluded_name: {
            type: "string",
            title: LABEL,
            default: field,
            "x-karta-field": { input: "excluded_areas" },
          },
        },
      },
    };
    return { "GET /api/tools": { body: { tools: [installed({ manifest })] } } };
  };
  const choose = async (field: string) => {
    setup(withDefault(field), EVERYTHING);
    await chooseOption(await box("Layer"), "Districts");
    await press(/^Available land/);
    await press("More settings");
    await chooseOption(await box("Excluded areas (optional)"), "Flood zones");
  };

  it("shows the field that is used while none is chosen", async () => {
    await choose("risk");
    expect(await box(LABEL)).toHaveTextContent("risk (default)");
    await userEvent.click(await box(LABEL));
    expect(screen.queryByRole("option", { name: "None" })).toBeNull();
  });

  it("names a default that the layer doesn't have", async () => {
    await choose("gone");
    expect(await box(LABEL)).toHaveTextContent("Choose a field");
    expect(screen.getByText("Default: gone.")).toBeInTheDocument();
  });
});

describe("a recipe from a file (D-262)", () => {
  const FILE = {
    format: "karta-recipe",
    version: 1,
    title: "At risk",
    recipe: {
      version: 1,
      source: "layer1",
      steps: [{ tool: "clip", layer: "layer2", where: { attr: "risk", op: "eq", value: "high" } }],
    },
    layers: [
      { name: "layer1", title: "Schools", kind: "vector", geometryFamily: "point", fields: [] },
      {
        name: "layer2",
        title: "Rivers",
        kind: "vector",
        geometryFamily: "polygon",
        fields: [{ name: "risk", type: "text" }],
      },
    ],
    tools: [],
  };
  const open = async (content: unknown) => {
    await userEvent.upload(
      await screen.findByLabelText("Recipe file"),
      new File([JSON.stringify(content)], "recipe.json", { type: "application/json" }),
    );
  };

  it("asks for a layer for each of its own, those that fit first", async () => {
    setup({}, EVERYTHING);
    await open(FILE);
    const dialog = await screen.findByRole("dialog", { name: "Choose the layers" });
    // The one with the same title is there already.
    expect(within(dialog).getByRole("combobox", { name: "Schools" })).toHaveTextContent("Schools");
    const rivers = within(dialog).getByRole("combobox", { name: "Rivers" });
    await userEvent.click(rivers);
    expect((await screen.findAllByRole("option"))[0]).toHaveTextContent("Flood zones");
    await userEvent.click(screen.getByRole("option", { name: "Districts" }));
    expect(within(dialog).getByText(/has no field “risk”/)).toBeInTheDocument();
    await chooseOption(rivers, "Flood zones");
    await press("Open the recipe");
    expect(
      screen.getByText("Schools cut to Flood zones where risk is “high”."),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("At risk");
  });

  it("keeps a condition when its layer is only chosen in the editor", async () => {
    setup({}, EVERYTHING);
    await open(FILE);
    await press("Open the recipe");
    await chooseOption(await box("Keep what is inside"), "Flood zones");
    expect(
      screen.getByText("Schools cut to Flood zones where risk is “high”."),
    ).toBeInTheDocument();
  });

  it("says why a file can't be opened, and which tool isn't here", async () => {
    setup({}, EVERYTHING);
    await open({ hello: 1 });
    expect(await screen.findByText("This is not a recipe file.")).toBeInTheDocument();
    const tool = { tool: "custom", name: "land", inputs: {}, params: {} };
    await open({
      ...FILE,
      recipe: { ...FILE.recipe, steps: [...FILE.recipe.steps, tool] },
      tools: [{ name: "land", version: "1" }],
    });
    expect(await screen.findByText(/It needs a tool that can't be used here: land/)).toBeVisible();
  });
});
