/** What each kind of person sees on layers, uploads and maps (D-169, D-170). */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobDetailPage } from "../activity/JobDetailPage.tsx";
import { JobsPage } from "../activity/JobsPage.tsx";
import { UploadDetailPage, UploadsPage } from "../activity/UploadsPage.tsx";
import type { CurrentUser, KartaMap, Layer, Upload } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { MapsHomePage } from "../maps/MapsHomePage.tsx";
import { ShareDialog } from "../maps/ShareDialog.tsx";
import { createFakeXhr } from "../test/fakeXhr.ts";
import {
  ADMIN,
  EDITOR,
  findToast,
  makeLayer,
  PUBLISHER,
  renderAt,
  type StubRoutes,
  stubFetch,
  UNMANAGED,
  VIEWER,
} from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { clearToastsForTests } from "../ui/toast.tsx";
import { AddLayerPage } from "./AddLayerPage.tsx";
import { LayerDetailPage, type LayerTab } from "./LayerDetailPage.tsx";
import { LayersPage } from "./LayersPage.tsx";

vi.mock("../map/LayerMap.tsx", () => ({ LayerMap: () => <div data-testid="layer-map" /> }));

afterEach(() => {
  clearToastsForTests();
  cleanup();
  vi.unstubAllGlobals();
});

const FIELD = { id: "t-field", name: "Field" };
const PLANNING = { id: "t-plan", name: "Planning" };

const as = (user: CurrentUser, ui: ReactNode) => (
  <CurrentUserProvider user={user}>{ui}</CurrentUserProvider>
);

const uploaded = makeLayer({
  sourceType: "upload",
  sourceSchema: "karta_data",
  sourceTable: "roads_ab12",
  uploadId: "up1",
});
const PATH = `/api/layers/${uploaded.id}`;
/** The same layer in a manager's answer: Field manages it, and may not make layers public. */
const managed: Layer = {
  ...uploaded,
  canMakePublic: false,
  canDownloadOriginal: true,
  managedBy: [FIELD],
  canExport: true,
  canEdit: true,
};
const unmanaged: Layer = { ...uploaded, ...UNMANAGED, canExport: false, canEdit: false };

function makeUpload(overrides: Partial<Upload> = {}): Upload {
  return {
    id: "up1",
    filename: "roads.gpkg",
    size: 10,
    contentType: "application/geopackage+sqlite3",
    status: "done",
    error: null,
    createdAt: "2026-12-21T10:00:00Z",
    updatedAt: "2026-12-21T10:00:00Z",
    uploadedBy: { id: "u3", name: "Ada" },
    team: FIELD,
    ...overrides,
  };
}

function openLayer(
  user: CurrentUser,
  layer: Layer,
  { tab = "overview", routes = {} }: { tab?: LayerTab; routes?: StubRoutes } = {},
) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { layer } },
    [`GET ${PATH}/files`]: { body: { files: [] } },
    [`GET ${PATH}/edits`]: { body: { edits: [], total: 0 } },
    [`GET ${PATH}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
    [`GET ${PATH}/builds`]: { body: { builds: [], currentBuildId: null, activeJob: null } },
    [`GET ${PATH}/cache`]: {
      body: {
        cache: { tiles: 0, bytes: 0, currentTiles: 0, oldest: null, newest: null, lastPurge: null },
      },
    },
    "GET /api/uploads/up1": { body: { upload: makeUpload(), jobs: [], layers: [layer] } },
    ...routes,
  });
  const rendered = renderAt(
    `/layers/${layer.id}`,
    as(user, <LayerDetailPage id={layer.id} tab={tab} />),
  );
  return { ...stub, ...rendered };
}

const tabs = async () =>
  within(await screen.findByRole("navigation", { name: "Layer sections" }))
    .getAllByRole("link")
    .map((link) => link.textContent);

const region = (name: string) => screen.queryByRole("region", { name });

describe("A layer, for each kind of person", () => {
  it("gives an admin everything, Permissions too", async () => {
    openLayer(ADMIN, { ...uploaded, managedBy: [FIELD, PLANNING] });
    expect(await tabs()).toEqual([
      "Overview",
      "Data",
      "Fields",
      "Styles",
      "Publishing",
      "Permissions",
    ]);
    expect(screen.getByText(/Managed by Field, Planning/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Public/ })).toBeInTheDocument();
  });

  it("gives a publisher who manages it all but Permissions and going public", async () => {
    openLayer(PUBLISHER, managed);
    expect(await tabs()).toEqual(["Overview", "Data", "Fields", "Styles", "Publishing"]);
    expect(screen.getByText(/Managed by Field/)).toBeInTheDocument();
    expect(screen.queryByText(/change this layer|can change it/)).toBeNull();
    expect(region("Data source")).toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Use this view as the thumbnail" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download original file" })).toBeInTheDocument();
    // Visibility is told, not offered.
    const visibility = region("Visibility") as HTMLElement;
    expect(visibility).toHaveTextContent("Private");
    expect(within(visibility).queryByRole("radio")).toBeNull();
  });

  it("lets a publisher whose team may make it public do so", async () => {
    const { calls } = openLayer(
      PUBLISHER,
      { ...managed, canMakePublic: true },
      { routes: { [`PATCH ${PATH}`]: { body: { layer: managed } } } },
    );
    await userEvent.click(await screen.findByRole("radio", { name: /Public/ }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ visibility: "public" }),
    );
    // Row rules are for admins to read: the server decides.
    expect(calls.some((call) => call.path === `${PATH}/permissions`)).toBe(false);
  });

  it.each([
    ["publisher", PUBLISHER, "None of your teams manages this layer, so you can't change it."],
    [
      "publisher in no team",
      { ...PUBLISHER, teams: [] },
      "You're not in a team yet, so you can't change this layer.",
    ],
    [
      "editor",
      EDITOR,
      "Only admins and the publishers of a team that manages this layer can change it.",
    ],
    [
      "viewer",
      VIEWER,
      "Only admins and the publishers of a team that manages this layer can change it.",
    ],
  ])("shows it read-only to a %s who doesn't manage it", async (_kind, user, note) => {
    const { calls } = openLayer(user, unmanaged, { tab: "publishing" });
    expect(await tabs()).toEqual(["Overview", "Data", "Styles"]);
    expect(screen.getByText(note)).toBeInTheDocument();
    for (const name of ["Data source", "Edit history", "Fields", "Mode"]) {
      expect(region(name)).toBeNull();
    }
    for (const name of ["Refresh", "Save", "More actions", "Export"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByRole("link", { name: "Download original file" })).toBeNull();
    expect(calls.some((call) => /builds|cache|files|permissions/.test(call.path))).toBe(false);
  });

  it("tells an editor who may edit its features where to", async () => {
    openLayer(EDITOR, { ...unmanaged, canEdit: true });
    expect(await screen.findByText(/You can edit its features under Data\./)).toBeInTheDocument();
  });

  it("doesn't ask for, or link to, an upload an editor can't open", async () => {
    const { calls } = openLayer(EDITOR, unmanaged);
    await tabs();
    expect(within(region("Source") as HTMLElement).getByText("Uploaded file")).toBeInTheDocument();
    expect(calls.some((call) => call.path === "/api/uploads/up1")).toBe(false);
  });
});

describe("What would remove a row rule, for a publisher", () => {
  it("is explained, without the dialog that drops rules", async () => {
    const { calls } = openLayer(PUBLISHER, managed, {
      tab: "publishing",
      routes: {
        [`PATCH ${PATH}`]: { status: 403, body: { error: "row_rule_admin_only", message: "x" } },
      },
    });
    const mode = within(await screen.findByRole("region", { name: "Mode" }));
    await userEvent.click(mode.getByRole("radio", { name: /Cached/ }));
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    await findToast(/only an admin can do that/);
    // The message is an alertdialog itself: no other one asks.
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    expect(calls.some((call) => call.path === `${PATH}/permissions`)).toBe(false);
  });

  it("is explained when a refresh finds a rule on a gone column", async () => {
    openLayer(PUBLISHER, managed, {
      routes: {
        [`POST ${PATH}/refresh`]: {
          status: 409,
          body: {
            error: "columns_no_longer_fit",
            message: "x",
            missing: ["region"],
            permissions: [{ id: "p1", teamId: "t9", teamName: "Others", action: "read" }],
          },
        },
      },
    });
    const [refresh] = await screen.findAllByRole("button", { name: "Refresh" });
    await userEvent.click(refresh as HTMLElement);
    await findToast(/only an admin can do that/);
    // The message is an alertdialog itself: no other one asks.
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
  });
});

describe("Deleting a layer", () => {
  async function askDelete() {
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    return screen.findByRole("alertdialog");
  }

  it("says how many maps of others hold a publisher back", async () => {
    openLayer(PUBLISHER, managed, {
      routes: {
        [`DELETE ${PATH}`]: {
          status: 409,
          body: { error: "layer_in_use", message: "x", otherMaps: 2 },
        },
      },
    });
    const dialog = await askDelete();
    expect(dialog).toHaveTextContent("If a team has a row rule on the layer, only an admin can");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete layer" }));
    expect(
      await within(dialog).findByText(
        "2 maps of other people use this layer, so only an admin can delete it.",
      ),
    ).toBeInTheDocument();
  });

  it("counts the maps that hold a publisher back, those they can't open too", async () => {
    openLayer(PUBLISHER, managed, {
      routes: {
        [`GET ${PATH}/maps`]: {
          body: {
            maps: [
              { id: "m1", slug: "city", title: "City", blocksDelete: true, opensLayer: false },
              { id: "m2", slug: "own", title: "Own", blocksDelete: false, opensLayer: false },
            ],
            otherMaps: 1,
            otherOpening: 0,
          },
        },
      },
    });
    const dialog = await askDelete();
    expect(await within(dialog).findByRole("link", { name: "City" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("2 maps of other people use this layer, so only an admin");
  });

  it.each([
    ["row_rule_admin_only", 403, /remove a team's row rule on the layer, and only an admin/],
    ["not_uploaded", 409, /wasn't made from an upload, so only an admin/],
    ["not_in_team", 403, /^The file belongs to none of your teams\.$/],
  ])("explains %s", async (error, status, text) => {
    openLayer(PUBLISHER, managed, {
      routes: {
        [`DELETE ${PATH}`]: {
          status,
          body: { error, message: "The file belongs to none of your teams." },
        },
      },
    });
    const dialog = await askDelete();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete layer" }));
    expect(await within(dialog).findByText(text)).toBeInTheDocument();
  });

  it("isn't offered to a publisher for a registered table they manage", async () => {
    openLayer(PUBLISHER, { ...managed, sourceType: "postgis_table", uploadId: null });
    expect(await tabs()).toContain("Publishing");
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
  });
});

describe("The layers list", () => {
  const list = (user: CurrentUser, layers: Layer[], routes: StubRoutes = {}) => {
    const stub = stubFetch({
      "GET /api/layers": { body: { layers, total: layers.length } },
      ...routes,
    });
    renderAt("/layers", as(user, <LayersPage />));
    return stub;
  };

  it("lets a publisher delete only their own uploads among those ticked", async () => {
    const mine = { ...managed, id: "l-mine", title: "Mine" };
    const theirs = { ...unmanaged, id: "l-theirs", title: "Theirs" };
    const { calls } = list(PUBLISHER, [mine, theirs], {
      "DELETE /api/layers/l-mine": { body: { uploadDeleted: null } },
    });
    expect(await screen.findByRole("button", { name: "Add layer" })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select Mine" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Theirs" }));
    const bar = within(screen.getByRole("toolbar", { name: "Bulk actions" }));
    expect(bar.queryByRole("button", { name: "Make public" })).toBeNull();
    await userEvent.click(bar.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete 1 layer?" });
    expect(dialog).toHaveTextContent("The other 1 selected is left as it is");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete layers" }));
    await findToast("Deleted 1 layer.");
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([
      "/api/layers/l-mine",
    ]);
  });

  it.each([
    ["publisher who manages none", PUBLISHER, true],
    ["editor", EDITOR, false],
    ["viewer", VIEWER, false],
  ])("has no tick boxes for a %s", async (_kind, user, adds) => {
    list(user, [unmanaged]);
    expect(await screen.findByRole("link", { name: "Country borders" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /^Select/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add layer" }) !== null).toBe(adds);
  });
});

describe("Add layer, for publishers", () => {
  const settings = {
    maxBytes: 1000,
    multipartThreshold: 500,
    partSize: 100,
    extensions: [".gpkg"],
    vectorExtensions: [".gpkg"],
    rasterExtensions: [],
  };
  function open(user: CurrentUser, routes: StubRoutes = {}) {
    vi.stubGlobal("XMLHttpRequest", createFakeXhr().Xhr);
    const stub = stubFetch({
      "GET /api/uploads/settings": { body: settings },
      "POST /api/uploads": {
        status: 201,
        body: {
          upload: makeUpload({ status: "pending" }),
          method: "single",
          url: "https://s3.test/object",
          headers: {},
        },
      },
      "POST /api/uploads/up1/complete": {
        body: { upload: makeUpload({ status: "uploaded" }), job: { id: "job1", status: "queued" } },
      },
      ...routes,
    });
    return { ...stub, ...renderAt("/layers/new", as(user, <AddLayerPage />)) };
  }
  const pick = async () => {
    await userEvent.upload(
      await screen.findByLabelText("Choose a file to upload"),
      new File(["x"], "roads.gpkg"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Upload" }));
  };

  it("is only the upload, with their one team chosen", async () => {
    const { calls, current } = open(PUBLISHER);
    expect(await screen.findByRole("combobox", { name: "Team" })).toHaveTextContent("Field");
    expect(screen.queryByRole("button", { name: /PostGIS table|Remote source/ })).toBeNull();
    await pick();
    await waitFor(() => expect(current()).toBe("/jobs/job1"));
    expect(calls.find((call) => call.path === "/api/uploads")?.body).toMatchObject({
      teamId: "t-field",
    });
    expect(calls.some((call) => /sources|\/api\/teams/.test(call.path))).toBe(false);
  });

  it("asks which team when they are in several", async () => {
    const { calls } = open({ ...PUBLISHER, teams: [FIELD, PLANNING] });
    await pick();
    expect(await screen.findByText("Choose a team.")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    await chooseOption(screen.getByRole("combobox", { name: "Team" }), "Planning");
    await userEvent.click(screen.getByRole("button", { name: "Upload" }));
    await waitFor(() =>
      expect(calls.find((call) => call.path === "/api/uploads")?.body).toMatchObject({
        teamId: "t-plan",
      }),
    );
  });

  it("keeps the file when they have left the team meanwhile", async () => {
    open(PUBLISHER, {
      "POST /api/uploads": { status: 403, body: { error: "not_in_team", message: "x" } },
    });
    await pick();
    expect(await screen.findByText(/You aren't in that team any more/)).toBeInTheDocument();
    expect(screen.getByText("roads.gpkg")).toBeInTheDocument();
  });

  it("explains, and offers no upload, to someone in no team", async () => {
    const { calls } = open({ ...PUBLISHER, teams: [] });
    expect(await screen.findByText("You need a team to upload")).toBeInTheDocument();
    expect(screen.queryByLabelText("Choose a file to upload")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("lets an admin pick a team or none", async () => {
    const { calls } = open(ADMIN, {
      "GET /api/sources/postgis": { body: { tables: [] } },
      "GET /api/layers": { body: { layers: [] } },
      "GET /api/teams": { body: { teams: [FIELD, PLANNING] } },
    });
    await userEvent.click(screen.getByRole("button", { name: /Upload a file/ }));
    const team = await screen.findByRole("combobox", { name: "Team" });
    expect(team).toHaveTextContent("No team");
    await pick();
    await waitFor(() => expect(calls.some((call) => call.path === "/api/uploads")).toBe(true));
    expect(calls.find((call) => call.path === "/api/uploads")?.body).not.toHaveProperty("teamId");
  });
});

describe("Empty pages, for a publisher", () => {
  const routes: StubRoutes = {
    "GET /api/layers": { body: { layers: [], total: 0 } },
    "GET /api/maps": { body: { maps: [], total: 0 } },
    "GET /api/uploads": { body: { uploads: [], total: 0 } },
  };
  const pages: [string, ReactNode, string][] = [
    ["/layers", <LayersPage key="layers" />, "No layers yet"],
    ["/maps", <MapsHomePage key="maps" />, "No maps yet"],
    ["/files/uploads", <UploadsPage key="uploads" />, "No uploads yet"],
  ];
  const ADDS = { name: /^(Add layer|Add a layer|Upload a file)$/ };
  const adding = () => [
    ...screen.queryAllByRole("button", ADDS),
    ...screen.queryAllByRole("link", ADDS),
  ];

  it.each(pages)("%s offers a way to add data to someone in a team", async (path, page, title) => {
    stubFetch(routes);
    renderAt(path, as(PUBLISHER, page));
    await screen.findByText(title);
    expect(adding()).not.toHaveLength(0);
  });

  it.each(pages)("%s says to wait for a team to someone in none", async (path, page, title) => {
    stubFetch(routes);
    renderAt(path, as({ ...PUBLISHER, teams: [] }, page));
    await screen.findByText(title);
    expect(
      screen.getByText(/Once an admin adds you to a team, you can upload/),
    ).toBeInTheDocument();
    expect(adding()).toHaveLength(0);
  });
});

describe("Add layer, for an admin whose team list fails", () => {
  it("says so and offers Retry, instead of uploading to no team", async () => {
    let fails = true;
    stubFetch({
      "GET /api/sources/postgis": { body: { tables: [] } },
      "GET /api/layers": { body: { layers: [] } },
      "GET /api/uploads/settings": {
        body: {
          maxBytes: 1000,
          multipartThreshold: 500,
          partSize: 100,
          extensions: [".gpkg"],
          vectorExtensions: [".gpkg"],
          rasterExtensions: [],
        },
      },
      "GET /api/teams": () =>
        fails
          ? { status: 500, body: { error: "internal", message: "x" } }
          : { body: { teams: [FIELD] } },
    });
    renderAt("/layers/new?source=upload", as(ADMIN, <AddLayerPage />));
    expect(await screen.findByText("The teams could not be loaded")).toBeInTheDocument();
    expect(screen.queryByLabelText("Choose a file to upload")).toBeNull();
    fails = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("combobox", { name: "Team" })).toBeInTheDocument();
  });
});

describe("A file whose upload the person may not open", () => {
  it("is named without a link", async () => {
    openLayer(
      PUBLISHER,
      { ...managed, uploadId: null, canDownloadOriginal: false },
      {
        routes: {
          [`GET ${PATH}/files`]: {
            body: {
              files: [
                {
                  jobId: "j1",
                  action: "load",
                  current: true,
                  filename: "roads.gpkg",
                  size: 10,
                  finishedAt: "2026-12-21T10:00:00Z",
                },
              ],
            },
          },
        },
      },
    );
    const source = within(await screen.findByRole("region", { name: "Data source" }));
    expect(await source.findByText("roads.gpkg")).toBeInTheDocument();
    expect(source.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("link", { name: "Download original file" })).toBeNull();
  });
});

describe("Uploads and jobs, for publishers", () => {
  it("says when the team was deleted during the upload", async () => {
    stubFetch({
      "GET /api/jobs/job1": {
        body: {
          job: {
            id: "job1",
            type: "vector_ingest",
            status: "succeeded",
            progress: 1,
            layerId: null,
            uploadId: null,
            layerIds: ["l1"],
            result: { team_gone: true },
            error: null,
            attempts: 1,
            createdAt: "2026-12-21T10:00:00Z",
            startedAt: null,
            finishedAt: null,
            createdBy: { id: "u3", name: "Ada" },
          },
          // Only admins read the layer now.
          layers: [],
        },
      },
    });
    renderAt("/jobs/job1", as(PUBLISHER, <JobDetailPage id="job1" />));
    expect(
      await screen.findByText(
        "The team was deleted during the upload, so only admins can see this layer.",
      ),
    ).toBeInTheDocument();
  });

  it("lists their teams' uploads, with the team", async () => {
    stubFetch({ "GET /api/uploads": { body: { uploads: [makeUpload()], total: 1 } } });
    renderAt("/files/uploads", as(PUBLISHER, <UploadsPage />));
    const row = (await screen.findByRole("link", { name: "roads.gpkg" })).closest("tr");
    expect(within(row as HTMLElement).getByText("Field")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Upload a file" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select roads.gpkg" })).toBeInTheDocument();
  });

  it("offers to delete an unused one", async () => {
    stubFetch({
      "GET /api/uploads/up1": { body: { upload: makeUpload(), jobs: [], layers: [] } },
    });
    renderAt("/files/uploads/up1", as(PUBLISHER, <UploadDetailPage id="up1" />));
    await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Delete upload" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("says whose jobs they see", async () => {
    stubFetch({ "GET /api/jobs": { body: { jobs: [], total: 0 } } });
    renderAt("/jobs", as(PUBLISHER, <JobsPage />));
    expect(await screen.findByText(/and that of the layers you manage/)).toBeInTheDocument();
  });
});

describe("Sharing a map, for its owner", () => {
  const map: KartaMap = {
    id: "m1",
    slug: "city",
    title: "City",
    description: null,
    basemapId: null,
    noBasemap: false,
    visibility: "private",
    activeKeyCount: 0,
    listed: false,
    takenDown: false,
    thumbnailUrl: null,
    panelThumbnailUrl: null,
    thumbnailChosen: false,
    canEditWithoutClosed: false,
    canMakePublic: true,
    canEdit: true,
    teams: [],
    keywords: [],
    view: null,
    revision: 1,
    owner: { id: PUBLISHER.id, name: PUBLISHER.name },
    layers: [
      {
        layerId: "l-roads",
        styleId: null,
        visible: true,
        opacity: 1,
        layer: { slug: "roads", title: "Roads", visibility: "private" },
      } as unknown as KartaMap["layers"][number],
    ],
    groups: [],
    design: null,
    createdAt: "",
    updatedAt: "",
  };
  function share(canMakePublic: boolean, routes: StubRoutes = {}) {
    const stub = stubFetch({ "GET /api/maps/m1/teams": { body: { teams: [] } }, ...routes });
    renderAt(
      "/maps/m1",
      as(
        PUBLISHER,
        <ShareDialog
          open
          onOpenChange={() => {}}
          map={{ ...map, canMakePublic }}
          draftSlug="city"
          canAdminister={false}
          onMapChange={() => {}}
        />,
      ),
    );
    return stub;
  }

  it("has the public switch only where the map says so, and never keys", async () => {
    share(false);
    await screen.findByRole("region", { name: "Teams" });
    expect(region("Visibility")).toBeNull();
    cleanup();
    share(true);
    expect(await screen.findByRole("region", { name: "Visibility" })).toBeInTheDocument();
    expect(region("Keys for this map")).toBeNull();
  });

  it("asks first, and explains a row rule without reading permissions", async () => {
    const { calls } = share(true, {
      "POST /api/maps/m1/visibility": {
        status: 403,
        body: { error: "row_rule_admin_only", message: "x" },
      },
    });
    await userEvent.click(await screen.findByRole("radio", { name: /Public/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "Make this map public?" });
    expect(dialog).toHaveTextContent("Roads");
    await userEvent.click(within(dialog).getByRole("button", { name: "Make public" }));
    expect(await screen.findByText(/A layer on this map has a row rule/)).toBeInTheDocument();
    expect(calls.some((call) => call.path.endsWith("/permissions"))).toBe(false);
  });
});
