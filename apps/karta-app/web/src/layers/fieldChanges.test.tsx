/** Adding, renaming and removing fields of an uploaded layer from its page (D-178). */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import useSWR from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentUser, FieldUsage, Job, Layer } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import {
  ADMIN,
  makeLayer,
  PUBLISHER,
  renderAt,
  type StubHandler,
  type StubRoutes,
  stubFetch,
  UNMANAGED,
} from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { FeatureSettingsSection } from "./FeatureSettingsSection.tsx";
import { FieldsSection, hasOwnFields } from "./FieldsSection.tsx";
import { resetFieldChangesForTests, useFollowFieldChanges } from "./fieldChanges.ts";

const base = makeLayer({
  sourceType: "upload",
  sourceSchema: "karta_data",
  geometryColumn: "geom",
  primaryKey: "karta_fid",
  effectiveFeatureId: "karta_fid",
  attributes: [
    { name: "name", type: "text" },
    { name: "area", type: "double precision" },
  ],
  fields: [{ name: "area", label: "Area" }],
});
const PATH = `/api/layers/${base.id}`;
const JOB_ID = "99999999-9999-4999-8999-999999999999";

const NOTHING: FieldUsage = {
  styles: [],
  maps: [],
  otherMaps: 0,
  mapStyles: 0,
  mapStyleUses: [],
  mapBlocks: 0,
  rowRules: 0,
  settings: [],
};

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    type: "layer_fields",
    status: "running",
    progress: 0.5,
    layerId: base.id,
    layerIds: [],
    uploadId: null,
    result: null,
    error: null,
    attempts: 1,
    createdAt: "2026-12-24T10:00:00Z",
    startedAt: "2026-12-24T10:00:01Z",
    finishedAt: null,
    createdBy: { id: "u1", name: "Ada" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetFieldChangesForTests();
});

/** The page's part: follows the changes, and shows the layer in the cache. */
function Page({ layer }: { layer: Layer }) {
  useFollowFieldChanges(layer, hasOwnFields(layer));
  return (
    <>
      <FeatureSettingsSection layer={layer} />
      <FieldsSection layer={layer} />
    </>
  );
}
function Host() {
  const { data } = useSWR<{ layer: Layer }>(PATH);
  return data ? <Page layer={data.layer} /> : null;
}

/** The server: what it holds can be changed by the test, as the worker would. */
async function renderPage({
  layer = base,
  user = ADMIN,
  routes = {},
  active = [],
}: {
  layer?: Layer;
  user?: CurrentUser;
  routes?: StubRoutes;
  active?: Job[];
} = {}) {
  const server = { layer, job: makeJob(), active };
  const started: StubHandler = () => ({ status: 202, body: { job: server.job } });
  const stub = stubFetch({
    [`GET ${PATH}`]: () => ({ body: { layer: server.layer } }),
    [`GET ${PATH}/items`]: {
      body: {
        items: [],
        next: null,
        prev: null,
        estimatedCount: null,
        featureId: null,
        sorting: { columns: [], limited: null },
      },
    },
    [`GET ${PATH}/feature-settings`]: () => ({
      body: {
        featureIdColumn: null,
        effectiveFeatureId: "karta_fid",
        idCandidates: ["karta_fid"],
        timeAttribute: null,
        timeCandidates: [],
        searchAttributes: [],
        searchCandidates: server.layer.attributes
          .filter((attribute) => attribute.type === "text")
          .map((attribute) => attribute.name),
      },
    }),
    [`PATCH ${PATH}`]: ({ body }) => {
      server.layer = { ...server.layer, ...(body as Partial<Layer>) };
      return { body: { layer: server.layer } };
    },
    "GET /api/jobs": () => ({
      body: { jobs: server.active, total: server.active.length },
    }),
    [`GET /api/jobs/${JOB_ID}`]: () => ({ body: { job: server.job } }),
    [`POST ${PATH}/fields`]: started,
    [`PATCH ${PATH}/fields/area`]: started,
    [`DELETE ${PATH}/fields/area`]: started,
    [`GET ${PATH}/fields/area/usage`]: { body: NOTHING },
    ...routes,
  });
  renderAt(
    `/layers/${layer.id}`,
    <CurrentUserProvider user={user}>
      <Host />
    </CurrentUserProvider>,
  );
  await screen.findByRole("region", { name: "Fields" });
  await screen.findByRole("button", { name: "Reorder name" });
  const finish = async (overrides: Partial<Job>, change: Partial<Layer> = {}) => {
    server.active = [];
    server.job = makeJob({ status: "succeeded", progress: 1, ...overrides });
    server.layer = { ...server.layer, ...change };
    await act(() => vi.advanceTimersByTimeAsync(2100));
  };
  const sent = (method: string) =>
    stub.calls.filter((call) => call.method === method).map((call) => [call.path, call.body]);
  return { ...stub, server, finish, sent };
}

const section = () => within(screen.getByRole("region", { name: "Fields" }));
const save = () => section().getByRole("button", { name: "Save" });
const menu = async (name: string, item: string) => {
  await userEvent.click(section().getByRole("button", { name: `Change the field ${name}` }));
  return screen.findByRole("menuitem", { name: new RegExp(item) });
};
const RENAMED: Partial<Layer> = {
  attributes: [
    { name: "name", type: "text" },
    { name: "size", type: "double precision" },
  ],
  fields: [{ name: "size", label: "Area" }],
};
const RENAME_RESULT = { action: "rename", name: "area", new_name: "size" };

async function startRename() {
  await userEvent.click(await menu("area", "Rename field"));
  const dialog = await screen.findByRole("dialog");
  const input = within(dialog).getByRole("textbox", { name: "New name" });
  await userEvent.clear(input);
  await userEvent.type(input, " size ");
  await userEvent.click(within(dialog).getByRole("button", { name: "Rename field" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

describe("changing fields", () => {
  it.each([
    ["a registered table", { sourceType: "postgis_table" as const }, ADMIN],
    ["a layer someone doesn't manage", UNMANAGED, PUBLISHER],
  ])("is not offered on %s", async (_what, overrides, user) => {
    await renderPage({ layer: { ...base, ...overrides }, user });
    expect(screen.queryByRole("button", { name: "Add field" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Change the field/ })).toBeNull();
  });

  it("adds a field, shows the job, and the list follows", async () => {
    const { sent, finish } = await renderPage();
    await userEvent.click(section().getByRole("button", { name: "Add field" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a field" });
    const add = within(dialog).getByRole("button", { name: "Add field" });
    await userEvent.click(add);
    expect(within(dialog).getByText("Enter a name.")).toBeInTheDocument();
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await userEvent.type(name, "AREA");
    await userEvent.click(add);
    expect(within(dialog).getByText(/already a column called “area”/)).toBeInTheDocument();
    expect(sent("POST")).toEqual([]);
    await userEvent.clear(name);
    await userEvent.type(name, "built on ");
    await chooseOption(within(dialog).getByRole("combobox", { name: "Type" }), "Date");
    await userEvent.click(add);
    await waitFor(() =>
      expect(sent("POST")).toEqual([[`${PATH}/fields`, { name: "built on", type: "date" }]]),
    );
    expect(await section().findByText(/Adding/)).toHaveTextContent("Adding “built on”.");
    expect(section().getByRole("button", { name: "Add field" })).toBeDisabled();
    expect(section().getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      `/jobs/${JOB_ID}`,
    );

    await finish(
      { result: { action: "add", name: "built on" } },
      { attributes: [...base.attributes, { name: "built on", type: "date" }] },
    );
    expect(await section().findByText(/was added\./)).toHaveTextContent("“built on” was added.");
    expect(section().getByRole("textbox", { name: "Label of built on" })).toBeInTheDocument();
    expect(section().getByRole("button", { name: "Add field" })).toBeEnabled();
  });

  it("says first that a label is enough, and keeps what is unsaved through a rename", async () => {
    const { sent, finish } = await renderPage();
    const label = section().getByRole("textbox", { name: "Label of area" });
    await userEvent.type(label, " in ha");
    await userEvent.type(section().getByRole("textbox", { name: "Label of name" }), "Name");
    await chooseOption(
      section().getByRole("combobox", { name: "Popup title" }),
      "Area in ha (area)",
    );

    await userEvent.click(await menu("area", "Rename field"));
    expect(
      await screen.findByText(/give the field a label in its row instead/),
    ).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await startRename();
    expect(sent("PATCH")).toEqual([[`${PATH}/fields/area`, { name: "size" }]]);

    // Save waits, and typing goes on.
    expect(save()).toBeDisabled();
    expect(section().getByText(/Your changes are kept/)).toBeInTheDocument();
    await userEvent.type(label, "!");

    await finish({ result: RENAME_RESULT }, RENAMED);
    expect(await section().findByRole("textbox", { name: "Label of size" })).toHaveValue(
      "Area in ha!",
    );
    // The same input: the focus did not move.
    expect(label).toHaveFocus();
    expect(section().queryByRole("textbox", { name: "Label of area" })).toBeNull();
    expect(section().getByRole("textbox", { name: "Label of name" })).toHaveValue("Name");
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(sent("PATCH")).toHaveLength(2));
    expect(sent("PATCH")[1]).toMatchObject([
      PATH,
      {
        fields: [
          { name: "size", label: "Area in ha!" },
          { name: "name", label: "Name" },
        ],
        popupTitle: "size",
      },
    ]);
  });

  it("keeps what is unsaved when somebody else renames a field", async () => {
    const { finish, sent } = await renderPage({ active: [makeJob()] });
    expect(
      await section().findByText(/A field of this layer is being changed/),
    ).toBeInTheDocument();
    await userEvent.type(section().getByRole("textbox", { name: "Label of area" }), " in ha");
    expect(save()).toBeDisabled();
    await finish({ result: RENAME_RESULT }, RENAMED);
    expect(await section().findByRole("textbox", { name: "Label of size" })).toHaveValue(
      "Area in ha",
    );
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() =>
      expect(sent("PATCH")).toMatchObject([
        [PATH, { fields: [{ name: "size", label: "Area in ha" }] }],
      ]),
    );
  });

  it("carries an unsaved choice in the feature settings over a rename", async () => {
    const { finish, sent } = await renderPage({
      routes: {
        [`PATCH ${PATH}/fields/name`]: { status: 202, body: { job: makeJob() } },
      },
    });
    await userEvent.click(await screen.findByRole("checkbox", { name: "name" }));
    await userEvent.click(await menu("name", "Rename field"));
    const input = await screen.findByRole("textbox", { name: "New name" });
    await userEvent.type(input, "s{Enter}");
    await screen.findByText(/You can save when/);
    await finish(
      { result: { action: "rename", name: "name", new_name: "names" } },
      { attributes: [{ name: "names", type: "text" }, ...base.attributes.slice(1)] },
    );
    const box = await screen.findByRole("checkbox", { name: "names" });
    expect(box).toBeChecked();
    const features = within(screen.getByRole("region", { name: "Features" }));
    await waitFor(() => expect(features.getByRole("button", { name: "Save" })).toBeEnabled());
    await userEvent.click(features.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent("PATCH")[1]).toEqual([PATH, { searchAttributes: ["names"] }]));
  });

  it("leaves everything as it was when the job fails", async () => {
    const { finish } = await renderPage();
    const label = section().getByRole("textbox", { name: "Label of area" });
    await userEvent.type(label, "!");
    await startRename();
    await finish({ status: "failed", error: "The table is in use." });
    const alert = await section().findByRole("alert");
    expect(alert).toHaveTextContent("The field could not be renamed");
    expect(alert).toHaveTextContent("The table is in use.");
    expect(label).toHaveValue("Area!");
    expect(save()).toBeEnabled();
    await userEvent.click(section().getByRole("button", { name: "Dismiss" }));
    expect(section().queryByRole("alert")).toBeNull();
  });

  it("shows a refused name beside it, and any other refusal in the dialog", async () => {
    let reply = { status: 422, body: { error: "invalid_field_name", message: "Not that name." } };
    await renderPage({ routes: { [`POST ${PATH}/fields`]: () => reply } });
    await userEvent.click(section().getByRole("button", { name: "Add field" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "x{Enter}");
    expect(await within(dialog).findByText("Not that name.")).toBeInTheDocument();
    reply = { status: 409, body: { error: "layer_busy", message: "The layer is being built." } };
    await userEvent.click(within(dialog).getByRole("button", { name: "Add field" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The layer is being built.");
  });

  it("lists what uses a field before it is removed", async () => {
    const { sent, finish } = await renderPage({
      routes: {
        [`GET ${PATH}/fields/area/usage`]: {
          body: {
            ...NOTHING,
            styles: [
              { id: "s1", name: "By area", uses: ["look"] },
              { id: "s2", name: "Big ones", uses: ["filter"] },
              { id: "s3", name: "Named", uses: ["label"] },
              { id: "s4", name: "All of it", uses: ["look", "label", "filter"] },
              { id: "s5", name: "Ordered", uses: ["order"] },
              { id: "s6", name: "Raised", uses: ["height"] },
              { id: "s7", name: "Bridges", uses: ["base"] },
              { id: "s8", name: "Heat", uses: ["weight"] },
              { id: "s9", name: "Print", uses: ["look", "label", "filter"] },
              { id: "s10", name: "Night", uses: ["look", "label", "filter"] },
            ],
            mapStyles: 2,
            mapStyleUses: ["label", "filter"],
            settings: ["fields", "time"],
          },
        },
      },
    });
    await userEvent.type(section().getByRole("textbox", { name: "Label of name" }), "Name");
    await userEvent.click(await menu("area", "Remove field"));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByRole("link", { name: "By area" })).toHaveAttribute(
      "href",
      `/layers/${base.id}/styles/s1`,
    );
    expect(dialog).toHaveTextContent("its label and how it is shown, the time attribute.");
    // Each style by what it uses the field for, and nothing that is not so (D-229).
    const styles = within(dialog).getByRole("list", { name: "Styles using this field" });
    expect(
      within(styles)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "By area: its colours or sizes no longer follow the field.",
      "Big ones: what is filtered by it is no longer drawn.",
      "Named: its labels no longer show or follow it.",
      "All of it, Print and Night: their colours or sizes no longer follow the field, their labels no longer show or follow it, and what is filtered by it is no longer drawn.",
      "Ordered: its draw order no longer follows the field.",
      "Raised: its raised shapes lie flat on the ground.",
      "Bridges: its raised shapes start on the ground.",
      "Heat: its heat map is empty.",
    ]);
    expect(dialog).toHaveTextContent(
      "2 maps have styles of their own that use it. Without the field, their labels no longer show or follow it and what is filtered by it is no longer drawn.",
    );
    const remove = within(dialog).getByRole("button", { name: "Remove field" });
    await waitFor(() => expect(remove).toBeEnabled());
    await userEvent.click(remove);
    await waitFor(() => expect(sent("DELETE")).toEqual([[`${PATH}/fields/area`, undefined]]));
    await finish(
      {
        result: {
          action: "remove",
          name: "area",
          style_warnings: [{ style_id: "s1", style_name: "By area", columns: ["area"] }],
        },
      },
      { attributes: base.attributes.slice(0, 1), fields: [] },
    );
    expect(await section().findByText(/was removed/)).toBeInTheDocument();
    expect(section().getByRole("list", { name: "Styles to look over" })).toHaveTextContent(
      "By area",
    );
    expect(section().queryByRole("textbox", { name: "Label of area" })).toBeNull();
    // The other field's unsaved label is still there.
    expect(section().getByRole("textbox", { name: "Label of name" })).toHaveValue("Name");
    expect(section().getByRole("button", { name: "Add field" })).toHaveFocus();
  });

  it("does not remove a field that a row rule or a map's filter uses", async () => {
    await renderPage({
      user: PUBLISHER,
      routes: {
        [`GET ${PATH}/fields/area/usage`]: {
          body: { ...NOTHING, maps: [{ id: "m1", title: "Big sites" }], otherMaps: 2, rowRules: 1 },
        },
      },
    });
    await userEvent.click(await menu("area", "Remove field"));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("It can't be removed yet")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("1 row rule uses it. Only an admin can change a row rule.");
    expect(dialog).toHaveTextContent("3 maps filter the layer by it:");
    expect(dialog).toHaveTextContent("And 2 maps you can't open.");
    expect(within(dialog).getByRole("link", { name: "Big sites" })).toHaveAttribute(
      "href",
      "/maps/m1",
    );
    expect(within(dialog).getByRole("button", { name: "Remove field" })).toBeDisabled();
  });

  it("says why a published layer's field can't be renamed, nor the feature id removed", async () => {
    await renderPage({
      layer: { ...base, mode: "published", featureIdColumn: "name", effectiveFeatureId: "name" },
    });
    const rename = await menu("name", "Rename field");
    expect(rename).toHaveAttribute("aria-disabled", "true");
    expect(rename).toHaveTextContent("Switch it to live or cached first.");
    const remove = screen.getByRole("menuitem", { name: /Remove field/ });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    expect(remove).toHaveTextContent("It is the layer's feature id.");
  });

  it("has no menu for the key", async () => {
    await renderPage({
      layer: { ...base, attributes: [{ name: "karta_fid", type: "bigint" }, ...base.attributes] },
    });
    expect(screen.queryByRole("button", { name: "Change the field karta_fid" })).toBeNull();
    expect(screen.getByRole("button", { name: "Change the field area" })).toBeInTheDocument();
  });

  it("lets the first field be added to a layer without any", async () => {
    stubFetch({ "GET /api/jobs": { body: { jobs: [], total: 0 } } });
    renderAt("/", <FieldsSection layer={{ ...base, attributes: [], fields: [] }} />);
    expect(screen.getByText("No attributes besides the geometry.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add field" }));
    expect(await screen.findByRole("dialog", { name: "Add a field" })).toBeInTheDocument();
  });

  it.each([
    ["fields_changed", 409],
    ["invalid_fields", 400],
  ])("keeps the other edits when a save finds a field gone (%s)", async (error, status) => {
    const gone = { attributes: base.attributes.slice(0, 1), fields: [] };
    let refuse = true;
    const page = await renderPage({
      routes: {
        [`PATCH ${PATH}`]: ({ body }) => {
          if (refuse) {
            refuse = false;
            page.server.layer = { ...base, ...gone };
            return { status, body: { error, message: "Refused.", attribute: "area" } };
          }
          return { body: { layer: { ...base, ...gone, ...(body as Partial<Layer>) } } };
        },
      },
    });
    await userEvent.type(section().getByRole("textbox", { name: "Label of name" }), "Name");
    await userEvent.type(section().getByRole("textbox", { name: "Label of area" }), "!");
    await userEvent.click(save());
    expect(await section().findByText("The layer's fields changed meanwhile")).toBeInTheDocument();
    expect(section().queryByRole("textbox", { name: "Label of area" })).toBeNull();
    expect(section().getByRole("textbox", { name: "Label of name" })).toHaveValue("Name");
    await userEvent.click(save());
    await waitFor(() =>
      expect(page.sent("PATCH")[1]).toEqual([
        PATH,
        { fields: [{ name: "name", label: "Name" }], previousFields: [] },
      ]),
    );
    expect(section().queryByText("The layer's fields changed meanwhile")).toBeNull();
  });

  it("offers the saved feature settings when a field went meanwhile", async () => {
    await renderPage({
      routes: {
        [`PATCH ${PATH}`]: { status: 409, body: { error: "fields_changed", message: "No." } },
      },
    });
    const box = await screen.findByRole("checkbox", { name: "name" });
    await userEvent.click(box);
    const features = within(screen.getByRole("region", { name: "Features" }));
    await userEvent.click(features.getByRole("button", { name: "Save" }));
    const load = await features.findByRole("button", { name: "Load the saved settings" });
    expect(box).toBeChecked();
    await userEvent.click(load);
    expect(box).not.toBeChecked();
    expect(features.queryByText("The layer's fields changed meanwhile")).toBeNull();
  });
});
