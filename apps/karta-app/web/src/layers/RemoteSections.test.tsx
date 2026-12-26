import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Layer, RemoteLayerPatch, RemoteSource } from "../api/types.ts";
import { findToast, makeLayer, renderAt, type StubRequest, stubFetch } from "../test/utils.tsx";
import { LayerDetailPage } from "./LayerDetailPage.tsx";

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
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({ slug }: { slug: string }) => <div data-testid="layer-map">map {slug}</div>,
}));

beforeEach(() => {
  user.canAdminister = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const REMOTE: RemoteSource = {
  protocol: "xyz",
  url: "https://tiles.example.org/{z}/{x}/{y}.png?v=2",
  urlTemplate: "https://tiles.example.org/{z}/{x}/{y}.png?v=2",
  options: { tileSize: 256, minZoom: 0, maxZoom: 19, attribution: "© Example" },
  proxy: true,
  headerRules: [{ name: "Authorization", value: "Bearer {secret}" }],
  queryRules: [{ name: "debug" }],
  hasSecret: true,
  secretUpdatedAt: "2026-12-10T10:00:00Z",
};

function remoteLayer(remote: Partial<RemoteSource> = {}): Layer {
  return makeLayer({
    slug: "osm",
    title: "OSM tiles",
    kind: "raster",
    sourceType: "remote",
    sourceSchema: null,
    sourceTable: null,
    geometryColumn: null,
    geometryType: null,
    srid: null,
    primaryKey: null,
    attributes: [],
    remote: { ...REMOTE, ...remote },
  });
}

function renderDetail(layer: Layer) {
  const path = `/api/layers/${layer.id}`;
  let current = layer;
  const stub = stubFetch({
    [`GET ${path}`]: () => ({ body: { layer: current } }),
    [`PATCH ${path}/remote`]: ({ body }: StubRequest) => {
      const patch = body as RemoteLayerPatch;
      const remote = { ...(current.remote as RemoteSource) };
      if (patch.proxy === false) {
        Object.assign(remote, { proxy: false, headerRules: [], queryRules: [], hasSecret: false });
      }
      if (patch.headerRules) remote.headerRules = patch.headerRules;
      if (patch.queryRules) remote.queryRules = patch.queryRules;
      if (patch.secret === null) remote.hasSecret = false;
      if (typeof patch.secret === "string") {
        remote.hasSecret = true;
        remote.secretUpdatedAt = "2026-12-21T10:00:00Z";
      }
      current = { ...current, remote };
      const removed = patch.proxy === false ? ["headerRules", "queryRules", "secret"] : [];
      return { body: { layer: current, warnings: [], removed } };
    },
    "POST /api/remote/probe": {
      body: { probe: { ok: true, status: 200, contentType: "image/png", ms: 12, message: "" } },
    },
  });
  const rendered = renderAt(`/layers/${layer.id}`, <LayerDetailPage id={layer.id} />);
  return { ...stub, ...rendered };
}

const patches = (calls: StubRequest[]) =>
  calls.filter((c) => c.method === "PATCH").map((c) => c.body);
const section = (name: string) => within(screen.getByRole("region", { name }));

describe("Remote layer detail", () => {
  it("shows the badges, the source, and only the tabs that apply", async () => {
    renderDetail(remoteLayer());
    await screen.findByRole("heading", { name: "OSM tiles" });
    expect(screen.getByText("Remote")).toBeInTheDocument();
    expect(screen.getByText("Proxied")).toBeInTheDocument();
    const tabs = within(screen.getByRole("navigation", { name: "Layer sections" }));
    expect(tabs.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Overview",
      "Styles",
      "Permissions",
    ]);
    const source = section("Source");
    expect(source.getByText("Raster tiles (XYZ)")).toBeInTheDocument();
    expect(source.getAllByText("https://tiles.example.org/{z}/{x}/{y}.png?v=2")).toHaveLength(2);
    expect(source.getByText("0 to 19")).toBeInTheDocument();
    expect(source.getByText("© Example")).toBeInTheDocument();
    // Not an OGC collection (D-091), and no refresh or zoom section.
    expect(screen.queryByLabelText("OGC collection")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Zoom range" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Refresh/ })).not.toBeInTheDocument();
  });

  it("shows no Proxied badge and no proxy section to non-admins", async () => {
    user.canAdminister = false;
    const layer = remoteLayer();
    layer.remote = { protocol: "xyz", proxy: false };
    renderDetail(layer);
    await screen.findByRole("heading", { name: "OSM tiles" });
    expect(screen.getByText("Remote")).toBeInTheDocument();
    expect(screen.queryByText("Proxied")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Proxy" })).not.toBeInTheDocument();
    expect(section("Source").getByText("Raster tiles (XYZ)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("keeps the secret write-only: Replace and Remove send the right PATCH", async () => {
    const { calls } = renderDetail(remoteLayer());
    await screen.findByRole("heading", { name: "OSM tiles" });
    const proxy = section("Proxy");
    expect(proxy.getByText("Set (changed Dec 10, 2026)")).toBeInTheDocument();
    // The stored rules show; the secret is nowhere.
    expect(proxy.getByLabelText("Header rules: value 1")).toHaveValue("Bearer {secret}");

    await userEvent.click(proxy.getByRole("button", { name: "Replace" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Replace the secret" }));
    const field = dialog.getByLabelText("New secret");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveValue("");
    await userEvent.type(field, "n3w");
    await userEvent.click(dialog.getByRole("button", { name: "Save secret" }));
    await waitFor(() => expect(patches(calls)).toEqual([{ secret: "n3w" }]));
    expect(await proxy.findByText("Set (changed Dec 21, 2026)")).toBeInTheDocument();

    // Opening Replace again starts empty.
    await userEvent.click(proxy.getByRole("button", { name: "Replace" }));
    const again = within(await screen.findByRole("dialog", { name: "Replace the secret" }));
    expect(again.getByLabelText("New secret")).toHaveValue("");
    await userEvent.click(again.getByRole("button", { name: "Cancel" }));

    await userEvent.click(proxy.getByRole("button", { name: "Remove" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Remove the secret?" }));
    await userEvent.click(confirm.getByRole("button", { name: "Remove secret" }));
    await waitFor(() => expect(patches(calls)).toEqual([{ secret: "n3w" }, { secret: null }]));
    expect(await proxy.findByText("Not set")).toBeInTheDocument();
    expect(proxy.getByRole("button", { name: "Set secret" })).toBeInTheDocument();
  });

  it("asks before turning the proxy off, then hides the rules", async () => {
    const { calls } = renderDetail(remoteLayer());
    await screen.findByRole("heading", { name: "OSM tiles" });
    const proxy = section("Proxy");
    await userEvent.click(proxy.getByRole("switch", { name: "Proxy through Karta" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Turn off the proxy?" }));
    expect(confirm.getByText("The rules and the secret are removed.")).toBeInTheDocument();
    await userEvent.click(confirm.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(patches(calls)).toEqual([{ proxy: false }]));
    await waitFor(() => expect(proxy.queryByText("Header rules")).not.toBeInTheDocument());
    expect(proxy.getByRole("switch")).not.toBeChecked();
    expect(
      await findToast("The proxy is off. Removed: header rules, query rules, the secret."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Proxied")).not.toBeInTheDocument();
  });

  it("saves edited rules and tests the connection", async () => {
    const { calls } = renderDetail(remoteLayer());
    await screen.findByRole("heading", { name: "OSM tiles" });
    const proxy = section("Proxy");
    const value = proxy.getByLabelText("Query rules: value 1");
    expect(value).toBeDisabled();
    await userEvent.click(proxy.getByRole("checkbox", { name: "Remove" }));
    await userEvent.type(proxy.getByLabelText("Query rules: value 1"), "0");
    await userEvent.click(proxy.getByRole("button", { name: "Save rules" }));
    await waitFor(() =>
      expect(patches(calls)).toEqual([
        {
          headerRules: [{ name: "Authorization", value: "Bearer {secret}" }],
          queryRules: [{ name: "debug", value: "0" }],
        },
      ]),
    );
    await userEvent.click(proxy.getByRole("button", { name: "Test connection" }));
    expect(await proxy.findByText("Connected")).toBeInTheDocument();
    expect(calls.find((c) => c.path === "/api/remote/probe")?.body).toMatchObject({
      protocol: "xyz",
      proxy: true,
      layerId: expect.any(String),
    });
  });

  it("asks for the secret again when the address moves to another server (D-223)", async () => {
    const { calls } = renderDetail(remoteLayer());
    await screen.findByRole("heading", { name: "OSM tiles" });
    await userEvent.click(section("Source").getByRole("button", { name: "Edit" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit source" }));
    const field = dialog.getByLabelText("Address");
    const type = async (url: string) => {
      await userEvent.clear(field);
      await userEvent.type(field, url.replaceAll("{", "{{"));
    };
    await type("https://tiles.example.org/v2/{z}/{x}/{y}.png");
    expect(dialog.queryByLabelText("Secret")).not.toBeInTheDocument();
    await type("https://other.example.org/{z}/{x}/{y}.png");
    expect(
      dialog.getByText(/The stored secret was for the old server and is not sent to this one/),
    ).toBeInTheDocument();
    await userEvent.type(dialog.getByLabelText("Secret"), "n3w");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patches(calls)).toEqual([
        expect.objectContaining({
          url: "https://other.example.org/{z}/{x}/{y}.png",
          secret: "n3w",
        }),
      ]),
    );
  });

  it("says where else the secret goes, and when it goes nowhere (D-223)", async () => {
    const tiles = { protocol: "tilejson" as const, url: "https://api.example.org/t.json" };
    const template = (server: string) => ({ urlTemplate: `${server}/{z}/{x}/{y}.png` });
    const at = "https://tiles.example.org";
    const shown = async (remote: Partial<RemoteSource>) => {
      const { unmount } = renderDetail(remoteLayer({ ...tiles, ...remote }));
      await screen.findByRole("heading", { name: "OSM tiles" });
      const text = screen.getByRole("region", { name: "Proxy" }).textContent;
      unmount();
      return text;
    };
    expect(await shown(template("https://api.example.org"))).not.toMatch(/also goes to/);
    const older = await shown(template(at));
    expect(older).toMatch(`The secret also goes to ${at}`);
    expect(older).toMatch(/Nobody has confirmed that/);
    const confirmed = await shown({ ...template(at), options: { secretOrigin: at } });
    expect(confirmed).toMatch(`The secret also goes to ${at}`);
    expect(confirmed).not.toMatch(/Nobody has confirmed/);
    expect(await shown({ ...template(at), headerRules: [] })).not.toMatch(/also goes to/);
    const insecure = await shown(template("http://api.example.org"));
    expect(insecure).toMatch(/This layer's tiles are not loaded/);
  });

  it("asks before saved rules send the secret to another server (D-223)", async () => {
    const layer = remoteLayer();
    const at = "https://tiles.example.com";
    const path = `/api/layers/${layer.id}`;
    const { calls } = stubFetch({
      [`GET ${path}`]: { body: { layer } },
      [`PATCH ${path}/remote`]: ({ body }: StubRequest) =>
        (body as RemoteLayerPatch).options?.secretOrigin === at
          ? { body: { layer, warnings: [], removed: [] } }
          : {
              status: 400,
              body: { error: "secret_host_unconfirmed", message: "Another server.", origin: at },
            },
    });
    renderAt(`/layers/${layer.id}`, <LayerDetailPage id={layer.id} />);
    await screen.findByRole("heading", { name: "OSM tiles" });
    const proxy = section("Proxy");
    await userEvent.type(proxy.getByLabelText("Header rules: value 1"), "x");
    await userEvent.click(proxy.getByRole("button", { name: "Save rules" }));
    const ask = within(
      await screen.findByRole("alertdialog", { name: "Send the secret there too?" }),
    );
    await userEvent.click(ask.getByRole("button", { name: "Send it there" }));
    expect(await findToast("Rules saved.")).toBeInTheDocument();
    expect(patches(calls).at(-1)).toMatchObject({
      headerRules: [{ name: "Authorization", value: "Bearer {secret}x" }],
      options: { ...REMOTE.options, secretOrigin: at },
    });
  });
});
