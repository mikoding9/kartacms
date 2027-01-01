import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiKey, KartaMap } from "../api/types.ts";
import { makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { ShareDialog } from "./ShareDialog.tsx";

vi.mock("../auth/RequireSession.tsx", () => ({ useCurrentUser: () => ({ listsAll: false }) }));

afterEach(() => {
  vi.unstubAllGlobals();
});

const ORIGIN = "https://maps.example.org";
const SECRET = `karta_abcdefgh23_${"C".repeat(43)}`;

const parks = makeLayer({ id: "l-parks", slug: "parks", title: "Parks", visibility: "public" });
const roads = makeLayer({ id: "l-roads", slug: "roads", title: "Roads", visibility: "private" });
const lakes = makeLayer({ id: "l-lakes", slug: "lakes", title: "Lakes", visibility: "private" });

const mapLayer = (layer: typeof parks) => ({
  layerId: layer.id,
  styleId: null,
  visible: true,
  opacity: 1,
  closed: false,
  groupId: null,
  filter: null,
  filterProblem: null,
  interaction: null,
  style: null,
  below: null,
  layer: {
    id: layer.id,
    slug: layer.slug,
    title: layer.title,
    geometryType: layer.geometryType,
    kind: layer.kind,
    visibility: layer.visibility,
  },
  styleName: null,
});

function makeMap(overrides: Partial<KartaMap> = {}): KartaMap {
  return {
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
    canMakePublic: true,
    canEditWithoutClosed: false,
    canEdit: true,
    teams: [],
    keywords: [],
    view: null,
    revision: 3,
    owner: null,
    layers: [mapLayer(parks), mapLayer(roads), mapLayer(lakes)],
    groups: [],
    design: null,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

function makeKey(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: "k1",
    name: "Partner site",
    kind: "map",
    map: { id: "m1", slug: "city", title: "City" },
    user: { id: "u1", name: "Ada", email: "ada@example.org" },
    prefix: "abcdefgh23",
    access: "read",
    status: "active",
    createdAt: "2026-12-01T10:00:00Z",
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    ...overrides,
  };
}

function Harness({
  initial,
  draftSlug,
  onMapChange,
  canAdminister = true,
}: {
  initial: KartaMap;
  draftSlug?: string;
  onMapChange?: (map: KartaMap) => void;
  canAdminister?: boolean;
}) {
  const [map, setMap] = useState(initial);
  const [open, setOpen] = useState(true);
  return (
    <ShareDialog
      open={open}
      onOpenChange={setOpen}
      map={map}
      draftSlug={draftSlug ?? map.slug}
      origin={ORIGIN}
      canAdminister={canAdminister}
      onMapChange={(next) => {
        setMap(next);
        onMapChange?.(next);
      }}
    />
  );
}

function renderDialog(
  routes: StubRoutes = {},
  props: {
    initial?: KartaMap;
    draftSlug?: string;
    onMapChange?: (map: KartaMap) => void;
    canAdminister?: boolean;
  } = {},
) {
  const stub = stubFetch({
    "GET /api/api-keys": { body: { keys: [] } },
    "GET /api/maps": { body: { maps: [] } },
    ...routes,
  });
  const result = renderAt(
    "/maps/m1",
    <Harness
      initial={props.initial ?? makeMap()}
      {...(props.draftSlug !== undefined ? { draftSlug: props.draftSlug } : {})}
      {...(props.onMapChange ? { onMapChange: props.onMapChange } : {})}
      {...(props.canAdminister !== undefined ? { canAdminister: props.canAdminister } : {})}
    />,
  );
  return { ...stub, ...result };
}

const dialog = () => screen.getByRole("dialog", { name: "Share “City”" });

const TEAM_CHOICES = {
  teams: [
    { id: "r-field", name: "Field", shared: null, granted: [], unreadable: [] },
    {
      id: "r-planning",
      name: "Planning",
      shared: null,
      granted: [],
      unreadable: [{ id: "l-roads", title: "Roads" }],
    },
  ],
};

describe("ShareDialog › Teams (D-133)", () => {
  it("shares with a team that reads every layer at once", async () => {
    const onMapChange = vi.fn();
    const shared = makeMap({ teams: [{ id: "r-field", name: "Field", grants: true }] });
    const { calls } = renderDialog(
      {
        "GET /api/maps/m1/teams": { body: TEAM_CHOICES },
        "PUT /api/maps/m1/teams/r-field": { body: { map: shared } },
      },
      { onMapChange },
    );
    const teams = within(dialog()).getByRole("region", { name: "Teams" });
    const field = await within(teams).findByRole("checkbox", { name: "Field" });
    expect(field).toHaveAccessibleDescription("Reads every layer on this map.");
    await userEvent.click(field);
    await waitFor(() => expect(onMapChange).toHaveBeenCalledWith(shared));
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({});
  });

  it("asks an admin before a share grants layers the team can't read", async () => {
    const { calls } = renderDialog({
      "GET /api/maps/m1/teams": { body: TEAM_CHOICES },
      "PUT /api/maps/m1/teams/r-planning": { body: { map: makeMap() } },
    });
    const teams = within(dialog()).getByRole("region", { name: "Teams" });
    const planning = await within(teams).findByRole("checkbox", { name: "Planning" });
    expect(planning).toHaveAccessibleDescription("Can't read “Roads” on its own.");
    await userEvent.click(planning);
    const confirm = await screen.findByRole("alertdialog", { name: "Share with Planning?" });
    expect(
      within(confirm).getByRole("list", { name: "Layers the share grants" }),
    ).toHaveTextContent("Roads");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Share and grant these layers" }),
    );
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ grantLayers: true }),
    );
  });

  const SHARED = {
    teams: [
      {
        ...TEAM_CHOICES.teams[1],
        shared: { grants: true },
        granted: [{ id: "l-roads", title: "Roads" }],
        unreadable: [
          { id: "l-roads", title: "Roads" },
          { id: "l-parks", title: "Parks" },
        ],
      },
    ],
  };

  it("tells what a share grants from what the team still can't read, and grants that too (D-168)", async () => {
    const { calls } = renderDialog({
      "GET /api/maps/m1/teams": { body: SHARED },
      "PUT /api/maps/m1/teams/r-planning": { body: { map: makeMap() } },
    });
    expect(await screen.findByRole("checkbox", { name: "Planning" })).toHaveAccessibleDescription(
      "Reads “Roads” through this map, which it can't on its own. Can't read “Parks”.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Grant Planning “Parks”" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Share with Planning?" });
    const list = within(confirm).getByRole("list", { name: "Layers the share grants" });
    expect(list).toHaveTextContent(/^Parks$/);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Share and grant these layers" }),
    );
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ grantLayers: true }),
    );
  });

  it("has no Grant for an owner who isn't an admin", async () => {
    renderDialog({ "GET /api/maps/m1/teams": { body: SHARED } }, { canAdminister: false });
    expect(await screen.findByRole("checkbox", { name: "Planning" })).toHaveAccessibleDescription(
      /Can't read “Parks”\.$/,
    );
    expect(screen.queryByRole("button", { name: /^Grant/ })).toBeNull();
  });

  it("lets an owner share only with teams that read every layer, and shows only teams and the link", async () => {
    const { calls } = renderDialog(
      {
        "GET /api/maps/m1/teams": {
          body: {
            teams: [{ ...TEAM_CHOICES.teams[0], shared: { grants: false } }, TEAM_CHOICES.teams[1]],
          },
        },
        "DELETE /api/maps/m1/teams/r-field": { body: { map: makeMap() } },
      },
      { canAdminister: false, initial: makeMap({ canMakePublic: false }) },
    );
    const teams = within(dialog()).getByRole("region", { name: "Teams" });
    const planning = await within(teams).findByRole("checkbox", { name: "Planning" });
    // Base UI's checkbox is a span: disabled shows as aria-disabled.
    expect(planning).toHaveAttribute("aria-disabled", "true");
    expect(planning).toHaveAccessibleDescription(
      "Can't read “Roads”. Only an admin can share the map with this team.",
    );
    expect(within(dialog()).queryByRole("region", { name: "Visibility" })).not.toBeInTheDocument();
    expect(
      within(dialog()).queryByRole("region", { name: "Keys for this map" }),
    ).not.toBeInTheDocument();
    const field = within(teams).getByRole("checkbox", { name: "Field" });
    expect(field).toBeChecked();
    await userEvent.click(field);
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
  });
});

describe("ShareDialog", () => {
  it("lists the private layers before making the map public", async () => {
    const onMapChange = vi.fn();
    const { calls } = renderDialog(
      {
        "POST /api/maps/m1/visibility": ({ body }) => ({
          body: { map: makeMap({ visibility: (body as { visibility: "public" }).visibility }) },
        }),
      },
      { onMapChange },
    );
    await userEvent.click(within(dialog()).getByRole("radio", { name: /Public/ }));
    const confirm = await screen.findByRole("alertdialog", { name: "Make this map public?" });
    const list = within(confirm).getByRole("list", { name: "Private layers" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Roads", "Lakes"]);
    expect(confirm).toHaveTextContent(/at every zoom and over their whole extent/);
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await userEvent.click(within(confirm).getByRole("button", { name: "Make public" }));
    await waitFor(() => expect(onMapChange).toHaveBeenCalled());
    const post = calls.find((call) => call.path === "/api/maps/m1/visibility");
    expect(post?.body).toEqual({ visibility: "public" });
    await waitFor(() =>
      expect(within(dialog()).getByRole("radio", { name: /Public/ })).toBeChecked(),
    );
    expect(screen.queryByRole("dialog", { name: "Make this map public?" })).not.toBeInTheDocument();
  });

  it("names a layer the owner can't read any more (D-170)", async () => {
    const unread = { id: "l-x", title: null };
    renderDialog(
      {
        "GET /api/maps/m1/teams": {
          body: {
            teams: [
              { id: "r-a", name: "Field", shared: null, granted: [], unreadable: [unread] },
              {
                id: "r-b",
                name: "Planning",
                shared: null,
                granted: [],
                unreadable: [{ id: "l-roads", title: "Roads" }, unread, { id: "l-y", title: null }],
              },
            ],
          },
        },
      },
      { canAdminister: false },
    );
    const teams = within(dialog()).getByRole("region", { name: "Teams" });
    expect(
      await within(teams).findByRole("checkbox", { name: "Field" }),
    ).toHaveAccessibleDescription(
      "Can't read a layer you can't see. Only an admin can share the map with this team.",
    );
    expect(within(teams).getByRole("checkbox", { name: "Planning" })).toHaveAccessibleDescription(
      "Can't read “Roads” and 2 layers you can't see. Only an admin can share the map with this team.",
    );
    expect(dialog()).not.toHaveTextContent("null");
  });

  it("lists the row rules a public map bypasses (D-085)", async () => {
    renderDialog({
      "GET /api/layers/l-roads/permissions": {
        body: {
          permissions: [
            {
              id: "p1",
              teamId: "r-viewer",
              teamName: "Viewer",
              layerId: "l-roads",
              layerSlug: "roads",
              layerTitle: "Roads",
              rowFilter: { attr: "name", op: "eq", value: "West" },
              rowFilterText: "name is “West”",
              createdAt: "",
              updatedAt: "",
            },
          ],
          rowRules: { allowed: true, reason: null },
        },
      },
    });
    await userEvent.click(within(dialog()).getByRole("radio", { name: /Public/ }));
    const confirm = await screen.findByRole("alertdialog", { name: "Make this map public?" });
    const rules = await within(confirm).findByRole("list", { name: "Row rules bypassed" });
    expect(rules).toHaveTextContent("Viewer reads only rows where name is “West”");
    expect(confirm).toHaveTextContent(/Row rules do not apply through a public map/);
  });

  it("makes a public map private without asking", async () => {
    const { calls } = renderDialog(
      { "POST /api/maps/m1/visibility": { body: { map: makeMap() } } },
      { initial: makeMap({ visibility: "public" }) },
    );
    await userEvent.click(within(dialog()).getByRole("radio", { name: /Private/ }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "POST")?.body).toEqual({
        visibility: "private",
      }),
    );
  });

  it("lets an admin list a public map in the catalogue (D-208)", async () => {
    const open = makeMap({ visibility: "public", listed: false });
    const { calls } = renderDialog(
      { "PUT /api/maps/m1/listing": { body: { map: { ...open, listed: true } } } },
      { initial: open },
    );
    const box = () => within(dialog()).getByRole("checkbox", { name: /List it in the public/ });
    expect(box()).not.toBeChecked();
    await userEvent.click(box());
    await waitFor(() => expect(box()).toBeChecked());
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ listed: true });
  });

  it("tells an owner that their map isn't listed, and gives the embed code (D-208)", () => {
    renderDialog(
      {},
      { initial: makeMap({ visibility: "public", listed: false }), canAdminister: false },
    );
    expect(dialog()).toHaveTextContent(/isn't listed in the public catalogue/);
    expect(within(dialog()).queryByRole("checkbox", { name: /List it/ })).toBeNull();
    expect(within(dialog()).getByLabelText("Embed code")).toBeInTheDocument();
    expect(dialog()).not.toHaveTextContent("Keys for this map");
  });

  it("tells an owner that an admin took their map down (D-208)", () => {
    renderDialog(
      {},
      { initial: makeMap({ takenDown: true, canMakePublic: false }), canAdminister: false },
    );
    expect(dialog()).toHaveTextContent(/An admin made this map private/);
    expect(within(dialog()).queryByRole("radio", { name: /Public/ })).toBeNull();
  });

  it("shows the viewer link with Copy", async () => {
    renderDialog();
    const link = within(dialog()).getByRole("textbox", { name: "Viewer link" });
    expect(link).toHaveValue(`${ORIGIN}/m/city#key=`);
    expect(dialog()).toHaveTextContent(/add a key for this map at the end: make one below/);
    const user = userEvent.setup();
    await user.click(within(dialog()).getByRole("button", { name: "Copy viewer link" }));
    await expect(navigator.clipboard.readText()).resolves.toBe(`${ORIGIN}/m/city#key=`);
    expect(within(dialog()).getByText("Copied to the clipboard.")).toBeInTheDocument();
  });

  it("gives a public map's address without a place for a key", () => {
    renderDialog({}, { initial: makeMap({ visibility: "public" }) });
    expect(within(dialog()).getByRole("textbox", { name: "Viewer link" })).toHaveValue(
      `${ORIGIN}/m/city`,
    );
  });

  it("sends an owner who can't make keys to an admin, not to their own keys", async () => {
    renderDialog({}, { canAdminister: false });
    expect(dialog()).toHaveTextContent(/an admin can make one. Never use a personal API key/);
    expect(dialog()).not.toHaveTextContent(/make one below/);
  });

  it("selects the text when the clipboard is not available", async () => {
    renderDialog();
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    const link = within(dialog()).getByRole("textbox", { name: "Viewer link" });
    await user.click(within(dialog()).getByRole("button", { name: "Copy viewer link" }));
    expect(link).toHaveFocus();
    expect((link as HTMLInputElement).selectionStart).toBe(0);
    expect((link as HTMLInputElement).selectionEnd).toBe(`${ORIGIN}/m/city#key=`.length);
    expect(within(dialog()).getByText(/Press Ctrl\+C/)).toBeInTheDocument();
  });

  it("creates a key and shows it once, with its key link and embed code", async () => {
    let keys: ApiKey[] = [];
    const { calls } = renderDialog({
      "GET /api/api-keys": () => ({ body: { keys } }),
      "POST /api/maps/m1/keys": ({ body }) => {
        const key = makeKey({ name: (body as { name: string }).name });
        keys = [key];
        return { status: 201, body: { key, secret: SECRET } };
      },
    });
    expect(await within(dialog()).findByText("No keys yet.")).toBeInTheDocument();
    expect(calls.find((call) => call.path === "/api/api-keys")?.url).toBe(
      "/api/api-keys?kind=map&mapId=m1",
    );
    await userEvent.click(within(dialog()).getByRole("button", { name: "New key" }));
    const form = within(dialog()).getByRole("form", { name: "New key" });
    await userEvent.type(within(form).getByRole("textbox", { name: "Name" }), "Partner site");
    await chooseOption(within(form).getByRole("combobox", { name: "Expires" }), "In 30 days");
    await userEvent.click(within(form).getByRole("button", { name: "Create key" }));

    expect(await within(dialog()).findByRole("textbox", { name: "Key" })).toHaveValue(SECRET);
    const post = calls.find((call) => call.path === "/api/maps/m1/keys");
    const body = post?.body as { name: string; expiresAt: string } | undefined;
    expect(body?.name).toBe("Partner site");
    expect(typeof body?.expiresAt).toBe("string");
    expect(dialog()).toHaveTextContent(/will not be shown again/);
    expect(within(dialog()).getByRole("textbox", { name: "Key link" })).toHaveValue(
      `${ORIGIN}/m/city#key=${SECRET}`,
    );
    expect(
      within(dialog()).getByRole("textbox", { name: "Embed code with the new key" }),
    ).toHaveValue(
      `<iframe src="${ORIGIN}/m/city?embed=1#key=${SECRET}" title="City" width="100%" height="480" style="border:0" loading="lazy" allowfullscreen></iframe>`,
    );
    expect(within(dialog()).getByRole("row", { name: "Partner site" })).toHaveTextContent(
      "karta_abcdefgh23_…",
    );

    await userEvent.click(within(dialog()).getByRole("button", { name: "Done" }));
    expect(within(dialog()).queryByRole("textbox", { name: "Key" })).not.toBeInTheDocument();
    expect(dialog()).not.toHaveTextContent(SECRET);
  });

  it("asks for a name before creating a key", async () => {
    const { calls } = renderDialog();
    await userEvent.click(await within(dialog()).findByRole("button", { name: "New key" }));
    await userEvent.click(within(dialog()).getByRole("button", { name: "Create key" }));
    expect(within(dialog()).getByText("Give the key a name.")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("revokes a key after a confirmation with the delay note", async () => {
    const { calls } = renderDialog({
      "GET /api/api-keys": { body: { keys: [makeKey()] } },
      "POST /api/api-keys/k1/revoke": {
        body: { key: makeKey({ status: "revoked", revokedAt: "2026-12-21T10:00:00Z" }) },
      },
    });
    const row = await within(dialog()).findByRole("row", { name: "Partner site" });
    await userEvent.click(within(row).getByRole("button", { name: "Revoke Partner site" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Revoke “Partner site”?" });
    expect(confirm).toHaveTextContent(
      /stops working within about 5 minutes at worst, usually within seconds/,
    );
    await userEvent.click(within(confirm).getByRole("button", { name: "Revoke key" }));
    await waitFor(() =>
      expect(within(dialog()).getByRole("row", { name: "Partner site" })).toHaveTextContent(
        "Revoked",
      ),
    );
    expect(calls.some((call) => call.path === "/api/api-keys/k1/revoke")).toBe(true);
    expect(
      within(dialog()).queryByRole("button", { name: "Revoke Partner site" }),
    ).not.toBeInTheDocument();
  });

  it("offers the embed code for a public map only", async () => {
    renderDialog({}, { initial: makeMap({ visibility: "public" }) });
    expect(within(dialog()).getByRole("textbox", { name: "Embed code" })).toHaveValue(
      `<iframe src="${ORIGIN}/m/city?embed=1" title="City" width="100%" height="480" style="border:0" loading="lazy" allowfullscreen></iframe>`,
    );
    expect(within(dialog()).getByRole("link", { name: /Open the viewer/ })).toHaveAttribute(
      "href",
      `${ORIGIN}/m/city`,
    );
  });

  it("explains how to embed a private map", async () => {
    renderDialog();
    expect(within(dialog()).queryByRole("textbox", { name: "Embed code" })).not.toBeInTheDocument();
    expect(dialog()).toHaveTextContent(/Make the map public to embed it, or create a key/);
  });

  it("uses the saved slug when the draft's differs, and says so", async () => {
    renderDialog({}, { draftSlug: "new-city" });
    expect(within(dialog()).getByRole("textbox", { name: "Viewer link" })).toHaveValue(
      `${ORIGIN}/m/city#key=`,
    );
    expect(dialog()).toHaveTextContent(/changed in the editor but not saved/);
  });
});
