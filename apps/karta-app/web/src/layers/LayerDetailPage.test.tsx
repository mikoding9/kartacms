import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Layer, LayerRef } from "../api/types.ts";
import { findToast, makeLayer, renderAt, stubFetch, UNMANAGED } from "../test/utils.tsx";
import { clearToastsForTests } from "../ui/toast.tsx";
import { resetFieldChangesForTests } from "./fieldChanges.ts";
import { LayerDetailPage, type LayerTab } from "./LayerDetailPage.tsx";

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
const preview = vi.hoisted(() => ({
  capture: (async () => new Blob()) as () => Promise<Blob>,
}));
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({
    slug,
    captureRef,
  }: {
    slug: string;
    captureRef?: { current: (() => Promise<Blob>) | null };
  }) => {
    if (captureRef) captureRef.current = () => preview.capture();
    return <div data-testid="layer-map">map {slug}</div>;
  },
}));

const layer = makeLayer();
const PATH = `/api/layers/${layer.id}`;

beforeEach(() => {
  user.canAdminister = true;
});
afterEach(() => {
  resetFieldChangesForTests();
  clearToastsForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function section(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

const EDITING = {
  state: "locked",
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

function renderDetail(routes: Parameters<typeof stubFetch>[0] = {}, tab: LayerTab = "overview") {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { layer } },
    [`GET ${PATH}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
    [`GET ${PATH}/schedule`]: { body: { schedule: null } },
    [`GET ${PATH}/edits`]: { body: { edits: [], next: null } },
    [`GET ${PATH}/editing`]: { body: { editing: EDITING } },
    [`GET ${PATH}/feature-settings`]: {
      body: {
        featureIdColumn: null,
        timeAttribute: null,
        effectiveFeatureId: "id",
        idCandidates: ["id"],
        searchAttributes: [],
        searchCandidates: [],
        timeCandidates: [],
      },
    },
    ...routes,
  });
  const path = tab === "overview" ? "" : `/${tab}`;
  const rendered = renderAt(
    `/layers/${layer.id}${path}`,
    <LayerDetailPage id={layer.id} tab={tab} />,
  );
  return { ...stub, ...rendered };
}

const patched =
  (changes: Partial<Layer>) =>
  ({ body }: { body: unknown }) => ({
    body: { layer: { ...layer, ...(body as Partial<Layer>), ...changes } },
  });

describe("LayerDetailPage", () => {
  it("renders the map and all sections", async () => {
    renderDetail();
    expect(await screen.findByRole("heading", { name: "Country borders" })).toBeInTheDocument();
    // The map is lazy-loaded (its own chunk), so it appears a moment later.
    expect(await screen.findByTestId("layer-map")).toHaveTextContent("map country-borders");
    expect(screen.getByText("rev 3")).toBeInTheDocument();
    for (const name of ["Details", "Visibility", "Source", "Links"]) {
      expect(section(name)).toBeInTheDocument();
    }
    const source = within(section("Source"));
    expect(source.getByText("public.country_borders")).toBeInTheDocument();
    expect(source.getByText("MultiPolygon · EPSG:4326")).toBeInTheDocument();
    // Those have tabs of their own, for whoever manages the layer (D-198).
    expect(source.queryByText("name")).toBeNull();
    expect(source.queryByText("Zoom range")).toBeNull();
    for (const name of ["Zoom range", "Fields", "Features", "Editing", "Edit history"]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
    }
    const links = within(section("Links"));
    expect(links.getByLabelText("OGC collection")).toHaveValue(
      `${window.location.origin}/ogc/collections/country-borders`,
    );
    expect(links.getByLabelText("TileJSON")).toHaveValue(
      `${window.location.origin}/ogc/collections/country-borders/tiles/WebMercatorQuad?f=tilejson`,
    );
    expect(links.getByLabelText("Style")).toHaveValue(
      `${window.location.origin}/pub/layers/country-borders/style.json`,
    );
    expect(links.getByText(/need a token/)).toBeInTheDocument();
  });

  it("has Editing for admins on a registered table, and follows what it finds (D-192)", async () => {
    let paused = false;
    const problems = [{ code: "has_rules", message: "The table has rewrite rules." }];
    const editing = { ...EDITING, state: "paused", problems };
    const { calls } = renderDetail(
      {
        [`GET ${PATH}`]: () => ({
          body: { layer: { ...layer, editBlock: paused ? "paused" : null } },
        }),
        [`GET ${PATH}/editing`]: () => {
          paused = true;
          return { body: { editing } };
        },
      },
      "data",
    );
    expect(await screen.findByText("The table has rewrite rules.")).toBeInTheDocument();
    // The layer said it could be edited: it is loaded again, once.
    await waitFor(() => expect(calls.filter((call) => call.path === PATH)).toHaveLength(2));
    expect(screen.queryByRole("region", { name: "Photos and files" })).toBeNull();

    cleanup();
    user.canAdminister = false;
    const theirs = renderDetail({}, "data");
    await screen.findByRole("region", { name: "OGC API Features" });
    expect(screen.queryByRole("region", { name: "Editing" })).toBeNull();
    expect(theirs.calls.some((call) => call.path.endsWith("/editing"))).toBe(false);
  });

  it("has a Data tab for feature layers, and Fields for whoever manages them (D-198)", async () => {
    renderDetail({}, "fields");
    const nav = await screen.findByRole("navigation", { name: "Layer sections" });
    expect(within(nav).getByRole("link", { name: "Data" })).toHaveAttribute(
      "href",
      `/layers/${layer.id}/data`,
    );
    expect(within(nav).getByRole("link", { name: "Fields" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(section("Fields")).toBeInTheDocument();
    expect(await within(section("Features")).findByLabelText("Feature id")).toBeInTheDocument();

    // Others get the overview, which tells them the attributes and the zoom range.
    cleanup();
    user.canAdminister = false;
    renderDetail({ [`GET ${PATH}`]: { body: { layer: makeLayer(UNMANAGED) } } }, "fields");
    expect(await screen.findByRole("list", { name: "Attributes" })).toHaveTextContent("name");
    expect(section("Source")).toHaveTextContent(`Zoom range${layer.minZoom} to ${layer.maxZoom}`);
    expect(screen.queryByRole("link", { name: "Fields" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Fields" })).toBeNull();
  });

  it("has no Data tab for a remote layer, and opens the rows on /data", async () => {
    stubFetch({
      [`GET ${PATH}`]: {
        body: { layer: { ...layer, sourceType: "remote", sourceTable: null, sourceSchema: null } },
      },
    });
    renderAt(`/layers/${layer.id}`, <LayerDetailPage id={layer.id} />);
    const nav = await screen.findByRole("navigation", { name: "Layer sections" });
    expect(within(nav).queryByRole("link", { name: "Data" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Features" })).toBeNull();
  });

  it("shows the Data tab's rows", async () => {
    stubFetch({
      [`GET ${PATH}`]: { body: { layer } },
      [`GET ${PATH}/items`]: {
        body: {
          items: [
            {
              id: 7,
              properties: { id: 7, name: "Atlantis" },
              geometryType: "Polygon",
              bbox: [0, 0, 1, 1],
            },
          ],
          next: null,
          prev: null,
          estimatedCount: 1,
          featureId: "id",
          sorting: { columns: ["id"], limited: null },
        },
      },
    });
    renderAt(`/layers/${layer.id}/data`, <LayerDetailPage id={layer.id} tab="data" />);
    expect(await screen.findByText("Atlantis")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Data" })).toHaveAttribute("aria-current", "page");
  });

  it("saves only the changed fields", async () => {
    const { calls } = renderDetail({ [`PATCH ${PATH}`]: patched({}) });
    await screen.findByRole("heading", { name: "Country borders" });
    const details = within(section("Details"));
    await userEvent.type(details.getByLabelText("Attribution"), "© Survey");
    await userEvent.click(details.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
      { attribution: "© Survey" },
    ]);
  });

  it("asks before a tab drops what was typed", async () => {
    renderDetail();
    await screen.findByRole("heading", { name: "Country borders" });
    const details = within(section("Details"));
    await userEvent.type(details.getByLabelText("Attribution"), "© Survey");
    await userEvent.click(screen.getByRole("link", { name: "Data" }));
    const question = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await userEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(details.getByLabelText("Attribution")).toHaveValue("© Survey");
  });

  it("saves keywords and the contact (D-122)", async () => {
    const { calls } = renderDetail({ [`PATCH ${PATH}`]: patched({}) });
    await screen.findByRole("heading", { name: "Country borders" });
    const details = within(section("Details"));
    await userEvent.type(details.getByLabelText("Keywords"), "borders{Enter}Admin, borders,");
    await userEvent.type(details.getByLabelText("Contact"), "gis@example.org");
    await userEvent.click(details.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
      { contact: "gis@example.org", keywords: ["borders", "Admin"] },
    ]);
    const chips = within(details.getByRole("list", { name: "Keywords added" }));
    expect(chips.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "borders",
      "Admin",
    ]);
  });

  it("saves the preview as the thumbnail (D-123)", async () => {
    const image = new Blob(["png"], { type: "image/png" });
    preview.capture = async () => image;
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:layer-thumb");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { calls } = renderDetail({
      [`PUT ${PATH}/thumbnail`]: { body: { thumbnailUrl: "/pub/thumbnails/t-9" } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(
      screen.getByText("The catalogue shows it once the layer is public."),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Use this view as the thumbnail" }));
    expect(await screen.findByText("Thumbnail saved")).toBeInTheDocument();
    const upload = calls.find((call) => call.path === `${PATH}/thumbnail`);
    expect(upload?.method).toBe("PUT");
    expect(upload?.body).toBe(image);
    expect(screen.getByRole("img", { name: "Thumbnail of the layer" })).toHaveAttribute(
      "src",
      "blob:layer-thumb",
    );
  });

  it("shows a public layer's current thumbnail, and why a capture failed", async () => {
    preview.capture = async () => {
      throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
    };
    const { calls } = renderDetail({
      [`GET ${PATH}`]: {
        body: { layer: { ...layer, visibility: "public", thumbnailUrl: "/pub/thumbnails/t-1" } },
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.getByRole("img", { name: "Thumbnail of the layer" })).toHaveAttribute(
      "src",
      "/pub/thumbnails/t-1",
    );
    await userEvent.click(screen.getByRole("button", { name: "Use this view as the thumbnail" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The basemap does not allow taking a picture of the map.",
    );
    expect(calls.some((call) => call.path.endsWith("/thumbnail"))).toBe(false);
  });

  it("shows a server error when saving fails", async () => {
    renderDetail({
      [`PATCH ${PATH}`]: { status: 400, body: { error: "invalid_title", message: "Too long." } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const details = within(section("Details"));
    await userEvent.type(details.getByLabelText("Title"), "!");
    await userEvent.click(details.getByRole("button", { name: "Save" }));
    expect(await details.findByText("Too long.")).toBeInTheDocument();
  });

  it("validates the zoom range before sending", async () => {
    const { calls } = renderDetail(
      {
        [`PATCH ${PATH}`]: patched({ revision: 4 }),
      },
      "publishing",
    );
    await screen.findByRole("heading", { name: "Country borders" });
    const zoom = within(section("Zoom range"));
    const min = zoom.getByLabelText("Minimum zoom");
    await userEvent.clear(min);
    await userEvent.type(min, "16");
    await userEvent.click(zoom.getByRole("button", { name: "Save zoom range" }));
    expect(zoom.getByRole("alert")).toHaveTextContent("0 ≤ minimum ≤ maximum ≤ 24");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);

    await userEvent.clear(min);
    await userEvent.type(min, "2");
    await userEvent.click(zoom.getByRole("button", { name: "Save zoom range" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ minZoom: 2 });
    expect(await screen.findByText("rev 4")).toBeInTheDocument();
  });

  it("shows the server's zoom error", async () => {
    renderDetail(
      {
        [`PATCH ${PATH}`]: {
          status: 400,
          body: { error: "invalid_zoom_range", message: "The server refused the zoom range." },
        },
      },
      "publishing",
    );
    await screen.findByRole("heading", { name: "Country borders" });
    const zoom = within(section("Zoom range"));
    await userEvent.clear(zoom.getByLabelText("Maximum zoom"));
    await userEvent.type(zoom.getByLabelText("Maximum zoom"), "20");
    await userEvent.click(zoom.getByRole("button", { name: "Save zoom range" }));
    expect(await findToast("The server refused the zoom range.")).toBeInTheDocument();
  });

  it("names the public maps that keep showing a layer made private (D-170)", async () => {
    const open = makeLayer({ visibility: "public" });
    const { calls } = renderDetail({
      [`GET ${PATH}`]: { body: { layer: open } },
      [`GET ${PATH}/maps`]: {
        body: {
          maps: [
            { id: "m1", slug: "city", title: "City", blocksDelete: false, opensLayer: true },
            { id: "m2", slug: "coast", title: "Coast", blocksDelete: false, opensLayer: false },
          ],
          otherMaps: 0,
          otherOpening: 0,
        },
      },
      [`PATCH ${PATH}`]: { body: { layer: { ...open, visibility: "private" } } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(within(section("Visibility")).getByRole("radio", { name: /Private/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "Make this layer private?" });
    expect(dialog).toHaveTextContent("These public maps keep showing it: City.");
    expect(within(dialog).getByRole("link", { name: "City" })).toHaveAttribute("href", "/maps/m1");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Make private" }));
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ visibility: "private" }),
    );
  });

  it.each([
    [true, 2, "These public maps keep showing it: City and 2 maps you can't open."],
    [false, 1, "1 public map you can't open keeps showing it."],
  ])("counts the public maps the user can't open (%s, %s)", async (opensLayer, others, text) => {
    renderDetail({
      [`GET ${PATH}`]: { body: { layer: makeLayer({ visibility: "public" }) } },
      [`GET ${PATH}/maps`]: {
        body: {
          maps: [{ id: "m1", slug: "city", title: "City", blocksDelete: false, opensLayer }],
          otherMaps: 3,
          otherOpening: others,
        },
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(within(section("Visibility")).getByRole("radio", { name: /Private/ }));
    expect(
      await screen.findByRole("alertdialog", { name: "Make this layer private?" }),
    ).toHaveTextContent(text);
  });

  it("makes a layer private without asking when no public map keeps showing it", async () => {
    const open = makeLayer({ visibility: "public" });
    const { calls } = renderDetail({
      [`GET ${PATH}`]: { body: { layer: open } },
      [`PATCH ${PATH}`]: { body: { layer: { ...open, visibility: "private" } } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(within(section("Visibility")).getByRole("radio", { name: /Private/ }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("switches visibility with a PATCH", async () => {
    const { calls } = renderDetail({ [`PATCH ${PATH}`]: patched({}) });
    await screen.findByRole("heading", { name: "Country borders" });
    const visibility = within(section("Visibility"));
    await userEvent.click(visibility.getByRole("radio", { name: /Public/ }));
    await vi.waitFor(() => expect(visibility.getByRole("radio", { name: /Public/ })).toBeChecked());
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ visibility: "public" });
    expect(within(section("Links")).getByText(/This layer is public/)).toBeInTheDocument();
  });

  it("refreshes and shows the new revision", async () => {
    renderDetail({
      [`POST ${PATH}/refresh`]: { body: { layer: { ...layer, revision: 4 } } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("rev 4")).toBeInTheDocument();
    expect(screen.getByText(/now at revision 4/)).toBeInTheDocument();
    expect(screen.getByText(/changed outside Karta/)).toBeInTheDocument();
  });

  it("warns after a refresh that the key of a view repeats", async () => {
    renderDetail({
      [`POST ${PATH}/refresh`]: {
        body: { layer: { ...layer, revision: 4, primaryKey: "zone_id" }, keyCheck: "repeats" },
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/now at revision 4/)).toBeInTheDocument();
    expect(
      screen.getByText(/The key column “zone_id” no longer has a different value in every row/),
    ).toBeInTheDocument();
  });

  it("says which columns a refresh found (D-132)", async () => {
    const columns = {
      added: ["girth"],
      removed: [],
      retyped: [],
      geometryTypeChanged: false,
      sridChanged: false,
      removedPermissions: [],
      reset: [],
      styleWarnings: [{ styleId: "s1", styleName: "Default", columns: ["height"] }],
    };
    const { calls } = renderDetail({
      [`POST ${PATH}/refresh`]: { body: { layer: { ...layer, revision: 4 }, columns } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/New column: “girth”/)).toBeInTheDocument();
    expect(screen.getByText(/The style “Default” still reads “height”/)).toBeInTheDocument();
    expect(calls.find((c) => c.path === `${PATH}/refresh`)?.body).toEqual({});
  });

  it("asks before a refresh removes what uses a gone column, then removes it", async () => {
    const { calls } = renderDetail({
      [`POST ${PATH}/refresh`]: ({ body }) =>
        (body as { allowDroppedColumns?: boolean }).allowDroppedColumns
          ? {
              body: {
                layer: { ...layer, revision: 4 },
                columns: {
                  added: [],
                  removed: ["species"],
                  retyped: [],
                  geometryTypeChanged: false,
                  sridChanged: false,
                  removedPermissions: [
                    { id: "p1", teamId: "r1", teamName: "Foresters", action: "read" },
                  ],
                  reset: ["time_attribute"],
                  styleWarnings: [],
                },
              },
            }
          : {
              status: 409,
              body: {
                error: "columns_no_longer_fit",
                message: 'The table no longer has the column "species", which this layer uses.',
                missing: ["species"],
                permissions: [{ id: "p1", teamId: "r1", teamName: "Foresters", action: "read" }],
                featureIdColumn: null,
                timeAttribute: "species",
              },
            },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("no longer has the column “species”");
    const removes = within(dialog).getByRole("list", { name: "What the refresh removes" });
    expect(removes).toHaveTextContent("The row rule of Foresters (read)");
    expect(removes).toHaveTextContent("does not get the whole layer");
    expect(removes).toHaveTextContent("The time attribute “species”");
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove them and refresh" }));
    expect(await screen.findByText(/1 row rule was removed/)).toBeInTheDocument();
    expect(screen.getByText(/The time attribute was reset/)).toBeInTheDocument();
    expect(calls.filter((c) => c.path === `${PATH}/refresh`).map((c) => c.body)).toEqual([
      {},
      { allowDroppedColumns: true },
    ]);
  });

  it("deletes after confirmation and goes back to the list", async () => {
    const { calls, location } = renderDetail({
      [`DELETE ${PATH}`]: { body: { uploadDeleted: null } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("public.country_borders itself is not touched");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete layer" }));
    await vi.waitFor(() => expect(location.history.at(-1)).toBe("/layers"));
    expect(calls.some((c) => c.method === "DELETE" && c.url === PATH)).toBe(true);
  });

  it("names the maps the layer is removed from", async () => {
    renderDetail({
      [`GET ${PATH}/maps`]: {
        body: {
          maps: [
            { id: "m1", slug: "city", title: "City", blocksDelete: false, opensLayer: false },
            { id: "m2", slug: "coast", title: "Coast", blocksDelete: false, opensLayer: false },
          ],
          otherMaps: 0,
          otherOpening: 0,
        },
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("It is removed from these 2 maps:")).toBeInTheDocument();
    const list = within(dialog).getByRole("list", { name: "Maps using this layer" });
    expect(within(list).getByRole("link", { name: "City" })).toHaveAttribute("href", "/maps/m1");
    expect(within(list).getByRole("link", { name: "Coast" })).toBeInTheDocument();
  });

  it("says when no map uses the layer", async () => {
    renderDetail();
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("No map uses this layer.")).toBeInTheDocument();
  });

  it("makes a new map with this layer and opens it", async () => {
    const { calls, location } = renderDetail({
      "POST /api/maps": { status: 201, body: { map: { id: "m9", title: "Country borders" } } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "New map with this layer" }));
    await vi.waitFor(() => expect(location.history.at(-1)).toBe("/maps/m9"));
    expect(calls.find((c) => c.method === "POST" && c.path === "/api/maps")?.body).toEqual({
      title: "Country borders",
      layerIds: [layer.id],
    });
  });

  it("shows why a delete was refused", async () => {
    renderDetail({
      [`DELETE ${PATH}`]: {
        status: 409,
        body: { error: "not_supported_yet", message: "Upload layers cannot be deleted yet." },
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete layer" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Upload layers cannot be deleted yet.",
    );
  });

  it("shows the schedule to whoever manages the layer, and not for remote layers (D-176)", async () => {
    renderDetail();
    expect(await screen.findByRole("heading", { name: "Refresh on a schedule" })).toBeVisible();
    cleanup();
    const remote = { ...layer, sourceType: "remote" as const };
    const { calls } = renderDetail({ [`GET ${PATH}`]: { body: { layer: remote } } });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("heading", { name: "Refresh on a schedule" })).toBeNull();
    expect(calls.some((call) => call.path.endsWith("/schedule"))).toBe(false);
  });

  it("is read-only for non-admins: overview and styles, no change actions (D-085)", async () => {
    user.canAdminister = false;
    const { calls } = renderDetail({
      [`GET ${PATH}`]: { body: { layer: { ...layer, ...UNMANAGED, access: "rows" } } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(
      screen.getByText(/Only admins and the publishers of a team that manages this layer/),
    ).toBeInTheDocument();
    expect(screen.getByText("Rows limited")).toBeInTheDocument();
    expect(await screen.findByTestId("layer-map")).toBeInTheDocument();
    expect(calls.some((call) => call.path.endsWith("/schedule"))).toBe(false);
    for (const name of ["Refresh", "Rebuild", "Delete", "Save", "Save zoom range"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    // Non-admins make their own maps from layers they can read.
    expect(screen.getByRole("button", { name: "New map with this layer" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Layer sections" });
    expect(within(nav).queryByRole("link", { name: "Publishing" })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "Permissions" })).not.toBeInTheDocument();
    expect(within(section("Details")).getByLabelText("Title")).toBeDisabled();
    expect(section("Visibility")).toHaveTextContent("Private");
    expect(within(section("Visibility")).queryByRole("radio")).not.toBeInTheDocument();
  });

  it("shows an upload layer's file and warns that its data table is dropped", async () => {
    const uploaded = makeLayer({
      sourceType: "upload",
      sourceSchema: "karta_data",
      sourceTable: "roads_ab12",
      uploadId: "up1",
    });
    stubFetch({
      [`GET ${PATH}`]: { body: { layer: uploaded } },
      "GET /api/uploads/up1": {
        body: {
          upload: {
            id: "up1",
            filename: "roads.gpkg",
            size: 10,
            contentType: "application/geopackage+sqlite3",
            status: "done",
            error: null,
            createdAt: "2026-12-21T10:00:00Z",
            updatedAt: "2026-12-21T10:00:00Z",
            uploadedBy: { id: "u1", name: "Ada" },
          },
          jobs: [],
          layers: [uploaded],
        },
      },
    });
    renderAt(`/layers/${layer.id}`, <LayerDetailPage id={layer.id} />);
    await screen.findByRole("heading", { name: "Country borders" });
    const source = within(section("Source"));
    expect(source.getByText(/Uploaded file/)).toBeInTheDocument();
    expect(await source.findByRole("link", { name: "roads.gpkg" })).toHaveAttribute(
      "href",
      "/files/uploads/up1",
    );
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "the data table karta_data.roads_ab12 loaded from the uploaded file is dropped too",
    );
    expect(dialog).not.toHaveTextContent("itself is not touched");
  });

  it("has a Data source section for admins on an upload layer only (D-116)", async () => {
    const uploaded = makeLayer({
      sourceType: "upload",
      sourceTable: "roads_ab12",
      uploadId: "up1",
    });
    renderDetail({
      [`GET ${PATH}`]: { body: { layer: uploaded } },
      [`GET ${PATH}/files`]: { body: { files: [] } },
      "GET /api/uploads/up1": { status: 404, body: { error: "upload_not_found", message: "No." } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(
      within(section("Data source")).getByRole("button", { name: /Replace data/ }),
    ).toBeInTheDocument();
  });

  it("shows Edit history to admins on an upload layer only (D-128)", async () => {
    renderDetail(
      { [`GET ${PATH}`]: { body: { layer: makeLayer({ sourceType: "upload" }) } } },
      "data",
    );
    const history = await screen.findByRole("region", { name: "Edit history" });
    expect(await within(history).findByText("No edits yet.")).toBeInTheDocument();
  });

  it("has no Edit history for a registered table or a non-admin", async () => {
    renderDetail({}, "data");
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("region", { name: "Edit history" })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
    cleanup();
    user.canAdminister = false;
    renderDetail(
      {
        [`GET ${PATH}`]: { body: { layer: makeLayer({ ...UNMANAGED, sourceType: "upload" }) } },
      },
      "data",
    );
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("region", { name: "Edit history" })).not.toBeInTheDocument();
  });

  it("has no Data source section for a registered table or a non-admin", async () => {
    renderDetail();
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("region", { name: "Data source" })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
    cleanup();
    user.canAdminister = false;
    renderDetail({
      [`GET ${PATH}`]: { body: { layer: makeLayer({ ...UNMANAGED, sourceType: "upload" }) } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("region", { name: "Data source" })).not.toBeInTheDocument();
  });

  it("offers the original file when the layer says so (D-101)", async () => {
    const uploaded = makeLayer({
      canDownloadOriginal: true,
      sourceType: "upload",
      sourceSchema: "karta_data",
      sourceTable: "roads_ab12",
      uploadId: "up1",
    });
    const routes = {
      [`GET ${PATH}`]: { body: { layer: uploaded } },
      "GET /api/uploads/up1": {
        status: 404,
        body: { error: "upload_not_found", message: "No upload." },
      },
    };
    renderDetail(routes);
    await screen.findByRole("heading", { name: "Country borders" });
    expect(
      within(section("Source")).getByRole("link", { name: "Download original file" }),
    ).toHaveAttribute("href", `${PATH}/upload/download`);
  });

  it("has no original-file link for who may not download it (D-101)", async () => {
    user.canAdminister = false;
    const uploaded = makeLayer({ ...UNMANAGED, sourceType: "upload", uploadId: "up1" });
    renderDetail({
      [`GET ${PATH}`]: { body: { layer: uploaded } },
      "GET /api/uploads/up1": { status: 403, body: { error: "admin_required" } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("link", { name: "Download original file" })).not.toBeInTheDocument();
  });

  it("has no original-file link for a registered table", async () => {
    renderDetail();
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("link", { name: "Download original file" })).not.toBeInTheDocument();
  });

  it("shows Export to those who may export (D-099)", async () => {
    renderDetail();
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.getByRole("button", { name: "Export" })).toBeInTheDocument();
  });

  it("hides Export from a team without the export permission", async () => {
    user.canAdminister = false;
    renderDetail({
      [`GET ${PATH}`]: { body: { layer: { ...layer, ...UNMANAGED, canExport: false } } },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("button", { name: "Export" })).not.toBeInTheDocument();
  });

  it("shows Export to a team with the export permission", async () => {
    user.canAdminister = false;
    renderDetail({ [`GET ${PATH}`]: { body: { layer: { ...layer, canExport: true } } } });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.getByRole("button", { name: "Export" })).toBeInTheDocument();
  });

  it("shows a not-found message with a way back", async () => {
    stubFetch({
      [`GET ${PATH}`]: { status: 404, body: { error: "layer_not_found", message: "No layer." } },
    });
    renderAt(`/layers/${layer.id}`, <LayerDetailPage id={layer.id} />);
    expect(await screen.findByText("Layer not found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to layers" })).toHaveAttribute("href", "/layers");
  });
});

describe("Deleting an upload layer and its file (D-156, D-258)", () => {
  const uploaded = makeLayer({
    sourceType: "upload",
    sourceSchema: "karta_data",
    sourceTable: "roads_ab12",
    uploadId: "up1",
  });
  const self: LayerRef = { id: uploaded.id, slug: uploaded.slug, title: uploaded.title };
  const parks: LayerRef = { id: "l2", slug: "parks", title: "Parks" };
  const uploadReply = (layers: LayerRef[], id = "up1", filename = "roads.gpkg", mine = true) => ({
    body: {
      upload: {
        id,
        filename,
        size: 2048,
        contentType: "application/geopackage+sqlite3",
        status: "done",
        error: null,
        createdAt: "2026-12-21T10:00:00Z",
        updatedAt: "2026-12-21T10:00:00Z",
        uploadedBy: { id: "u1", name: "Ada" },
        team: null,
        canDownload: true,
        inUse: "layer",
        mine,
        layers,
        layerCount: layers.length,
        earlierOf: null,
      },
      jobs: [],
      layers,
    },
  });

  async function openDelete(routes: Parameters<typeof stubFetch>[0] = {}) {
    const rendered = renderDetail({
      [`GET ${PATH}`]: { body: { layer: uploaded } },
      [`GET ${PATH}/files`]: { body: { files: [] } },
      "GET /api/uploads/up1": uploadReply([self]),
      ...routes,
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    const submit = () =>
      userEvent.click(within(dialog).getByRole("button", { name: "Delete layer" }));
    const deletes = () => rendered.calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    return { ...rendered, dialog, submit, deletes };
  }
  const OPTION = "Also delete the uploaded file (roads.gpkg, 2 KB)";

  it("deletes the file too by default", async () => {
    const { dialog, submit, deletes, location } = await openDelete({
      [`DELETE ${PATH}`]: { body: { uploadDeleted: true } },
    });
    const box = await within(dialog).findByRole("checkbox", { name: OPTION });
    expect(box).toBeChecked();
    expect(box).toHaveAccessibleDescription(
      "Untick to keep the file. A kept file stays in Files › Uploads and goes on counting towards your storage.",
    );
    // As while the file is looked up: the dialog starts on Cancel.
    await vi.waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    expect(dialog).toHaveTextContent("The uploaded file is deleted too.");
    expect(dialog).not.toHaveTextContent("The uploaded file stays");
    await submit();
    await findToast("Country borders and its file roads.gpkg were deleted.");
    expect(location.history.at(-1)).toBe("/layers");
    expect(deletes()).toEqual([`${PATH}?deleteUpload=up1`]);
  });

  it("keeps the file when unticked", async () => {
    const { dialog, submit, deletes, location } = await openDelete({
      [`DELETE ${PATH}`]: { body: { uploadDeleted: null } },
    });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: OPTION }));
    expect(within(dialog).getByRole("checkbox", { name: OPTION })).not.toBeChecked();
    expect(dialog).toHaveTextContent("The uploaded file stays in Files › Uploads.");
    expect(dialog).not.toHaveTextContent("is deleted too");
    await submit();
    await vi.waitFor(() => expect(location.history.at(-1)).toBe("/layers"));
    expect(deletes()).toEqual([PATH]);
  });

  it("says whose storage a kept file counts for, and that kept files are deleted after some days", async () => {
    const { dialog } = await openDelete({
      "GET /api/uploads/up1": uploadReply([self], "up1", "roads.gpkg", false),
      "GET /api/me/storage": { body: { used: 0, unused: 0, limit: null, unusedDays: 1 } },
    });
    const box = await within(dialog).findByRole("checkbox", { name: OPTION });
    expect(box).toHaveAccessibleDescription(
      "Untick to keep the file. A kept file stays in Files › Uploads for 1 day and counts towards the storage of the person who uploaded it until then.",
    );
    await userEvent.click(box);
    expect(dialog).toHaveTextContent("The uploaded file stays in Files › Uploads for 1 day.");
  });

  it("waits for the file to be known before it can delete", async () => {
    let answer: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { calls } = renderDetail({
      [`GET ${PATH}`]: { body: { layer: uploaded } },
      [`GET ${PATH}/files`]: { body: { files: [] } },
      "GET /api/uploads/up1": uploadReply([self]),
      [`DELETE ${PATH}`]: { body: { uploadDeleted: true } },
    });
    // The file's answer is held back.
    const stubbed = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes("/api/uploads/up1")) await waiting;
      return stubbed(...args);
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    const button = within(dialog).getByRole("button", { name: "Delete layer" });
    expect(button).toBeDisabled();
    // The box and its sentence hold their room unseen; what is seen says why Delete is off.
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(within(dialog).getByText("The uploaded file is deleted too.")).toHaveClass("invisible");
    expect(within(dialog).getByRole("status")).toHaveTextContent("Looking up the uploaded file…");
    await vi.waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    answer?.();
    await vi.waitFor(() => expect(within(dialog).queryByRole("status")).toBeNull());
    expect(await within(dialog).findByRole("checkbox", { name: OPTION })).toBeChecked();
    await vi.waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
        `${PATH}?deleteUpload=up1`,
      ]),
    );
  });

  it("ticks again when the dialog is opened again", async () => {
    const { dialog } = await openDelete();
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: OPTION }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const again = await screen.findByRole("alertdialog");
    expect(await within(again).findByRole("checkbox", { name: OPTION })).toBeChecked();
  });

  it("names the file in the toast", async () => {
    const { dialog, submit, deletes, location } = await openDelete({
      [`DELETE ${PATH}`]: { body: { uploadDeleted: true } },
    });
    await within(dialog).findByRole("checkbox", { name: OPTION });
    await submit();
    await findToast("Country borders and its file roads.gpkg were deleted.");
    expect(location.history.at(-1)).toBe("/layers");
    expect(deletes()).toEqual([`${PATH}?deleteUpload=up1`]);
  });

  it("says the file was kept, with a link, when it could not be deleted", async () => {
    const { dialog, submit, location } = await openDelete({
      [`DELETE ${PATH}`]: { body: { uploadDeleted: false } },
    });
    await within(dialog).findByRole("checkbox", { name: OPTION });
    await submit();
    await findToast(/could not be deleted and was kept/);
    const toasts = within(screen.getByRole("region", { name: "Notifications" }));
    expect(toasts.getByRole("link", { name: "Open roads.gpkg" })).toHaveAttribute(
      "href",
      "/files/uploads/up1",
    );
    expect(location.history.at(-1)).toBe("/layers");
  });

  it("disables the checkbox and names the other layers from the file", async () => {
    const { dialog, submit, deletes } = await openDelete({
      "GET /api/uploads/up1": uploadReply([self, parks]),
      [`DELETE ${PATH}`]: { body: { uploadDeleted: null } },
    });
    const box = await within(dialog).findByRole("checkbox", { name: OPTION });
    expect(box).toHaveAttribute("aria-disabled", "true");
    expect(box).toHaveAccessibleDescription("Another layer uses this file: Parks");
    expect(within(dialog).getByRole("link", { name: "Parks" })).toHaveAttribute(
      "href",
      "/layers/l2",
    );
    await submit();
    await vi.waitFor(() => expect(deletes()).toEqual([PATH]));
  });

  it("shows a refusal with its layers, and then disables the checkbox", async () => {
    let layers = [self];
    const { dialog, submit, location } = await openDelete({
      "GET /api/uploads/up1": () => uploadReply(layers),
      [`DELETE ${PATH}`]: () => {
        layers = [self, parks];
        return {
          status: 409,
          body: { error: "upload_in_use", message: "Another layer uses it.", layers: [parks] },
        };
      },
    });
    await within(dialog).findByRole("checkbox", { name: OPTION });
    await submit();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Another layer uses it. Used by: Parks",
    );
    await vi.waitFor(() =>
      expect(within(dialog).getByRole("checkbox", { name: OPTION })).toHaveAttribute(
        "aria-disabled",
        "true",
      ),
    );
    expect(location.history.at(-1)).toBe(`/layers/${layer.id}`);
  });

  const NEW_OPTION = "Also delete the uploaded file (new.gpkg, 2 KB)";
  const replaced = { ...uploaded, uploadId: "up2", sourceTable: "roads_cd34" };

  it("names the new file, and asks again, when the data was replaced meanwhile", async () => {
    // Replaced as the delete arrives: the panel may read the file again until then.
    let current = uploaded;
    const { dialog, submit, deletes, location } = await openDelete({
      [`GET ${PATH}`]: () => ({ body: { layer: current } }),
      "GET /api/uploads/up1": () => uploadReply(current === uploaded ? [self] : []),
      "GET /api/uploads/up2": uploadReply([self], "up2", "new.gpkg"),
      [`DELETE ${PATH}`]: ({ url }) => {
        if (url.endsWith("=up2")) return { body: { uploadDeleted: true } };
        current = replaced;
        return {
          status: 409,
          body: { error: "upload_changed", message: "The layer's data has been replaced." },
        };
      },
    });
    await within(dialog).findByRole("checkbox", { name: OPTION });
    await submit();
    // Nothing was deleted: the dialog stays, and names the file that would go now.
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("has been replaced");
    const box = await within(dialog).findByRole("checkbox", { name: NEW_OPTION });
    expect(box).toBeChecked();
    expect(within(dialog).queryByRole("checkbox", { name: OPTION })).toBeNull();
    expect(dialog).toHaveTextContent("karta_data.roads_cd34");
    expect(location.history.at(-1)).toBe(`/layers/${layer.id}`);

    await submit();
    await findToast("Country borders and its file new.gpkg were deleted.");
    expect(deletes()).toEqual([`${PATH}?deleteUpload=up1`, `${PATH}?deleteUpload=up2`]);
  });

  it("reads the layer again when the dialog opens", async () => {
    let reads = 0;
    const { dialog } = await openDelete({
      [`GET ${PATH}`]: () => ({ body: { layer: reads++ === 0 ? uploaded : replaced } }),
      "GET /api/uploads/up2": uploadReply([self], "up2", "new.gpkg"),
    });
    expect(await within(dialog).findByRole("checkbox", { name: NEW_OPTION })).toBeChecked();
  });

  it("keeps the dialog when reading the layer again fails", async () => {
    let reads = 0;
    const { dialog } = await openDelete({
      [`GET ${PATH}`]: () =>
        reads++ === 0 ? { body: { layer: uploaded } } : { status: 500, body: { error: "x" } },
    });
    expect(await within(dialog).findByRole("checkbox", { name: OPTION })).toBeInTheDocument();
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(dialog).toBeInTheDocument();
  });

  it("does not offer a file that is not this layer's any more", async () => {
    const { dialog, calls } = await openDelete({ "GET /api/uploads/up1": uploadReply([parks]) });
    await vi.waitFor(() => expect(calls.some((c) => c.path === "/api/uploads/up1")).toBe(true));
    await within(dialog).findByText("No map uses this layer.");
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
  });

  it("still deletes the layer when the file cannot be looked up", async () => {
    const { dialog, submit, deletes } = await openDelete({
      "GET /api/uploads/up1": { status: 500, body: { error: "internal", message: "Down." } },
      [`DELETE ${PATH}`]: { body: { uploadDeleted: null } },
    });
    expect(await within(dialog).findByText(/could not be looked up/)).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await submit();
    await vi.waitFor(() => expect(deletes()).toEqual([PATH]));
  });

  it("has no checkbox for a registered table", async () => {
    const { dialog } = await openDelete({ [`GET ${PATH}`]: { body: { layer } } });
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(dialog).not.toHaveTextContent("uploaded file");
  });
});

describe("a layer that started empty (D-179)", () => {
  it("does not speak of a file", async () => {
    const empty = makeLayer({ sourceType: "upload", uploadId: null, sourceSchema: "karta_data" });
    renderDetail({
      [`GET ${PATH}`]: { body: { layer: empty } },
      [`GET ${PATH}/files`]: { body: { files: [] } },
    });
    expect(await screen.findByText(/This layer started empty/)).toBeInTheDocument();
    expect(within(section("Source")).getByText(/^No file:/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete layer" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("its data table karta_data.country_borders is dropped too");
    expect(dialog).not.toHaveTextContent(/uploaded file/);
  });
});

describe("a field change on another tab (D-178)", () => {
  it("opens the styles once it is done, with the styles as they are then", async () => {
    const JOB = "job-1";
    const started = { id: JOB, type: "layer_fields", layerId: layer.id, status: "running" };
    let job = { ...started, progress: 0.5 };
    let styles = 0;
    const uploaded = makeLayer({ sourceType: "upload", uploadId: "up1" });
    const routes = {
      [`GET ${PATH}`]: { body: { layer: uploaded } },
      [`GET ${PATH}/files`]: { body: { files: [] } },
      [`GET ${PATH}/styles`]: () => {
        styles += 1;
        return { body: { styles: [] } };
      },
      "GET /api/jobs": { body: { jobs: [], total: 0 } },
      [`GET /api/jobs/${JOB}`]: () => ({ body: { job } }),
      [`POST ${PATH}/fields`]: () => ({ status: 202, body: { job } }),
    };
    const { unmount } = renderDetail(routes, "fields");
    await userEvent.click(await screen.findByRole("button", { name: "Add field" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "x{Enter}");
    await screen.findByText(/Adding/);
    unmount();
    renderAt(`/layers/${layer.id}/styles`, <LayerDetailPage id={layer.id} tab="styles" />);
    expect(await screen.findByText(/The styles open when that is done/)).toBeInTheDocument();
    const before = styles;
    job = { ...job, status: "succeeded", progress: 1 };
    await waitFor(() => expect(screen.queryByText(/The styles open when/)).toBeNull(), {
      timeout: 4000,
    });
    expect(styles).toBeGreaterThan(before);
  });
});
