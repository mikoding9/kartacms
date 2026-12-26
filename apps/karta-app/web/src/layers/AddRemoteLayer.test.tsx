import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CreateRemoteLayerInput,
  RemoteProbeInput,
  RemoteProbeResult,
  RemoteProtocol,
} from "../api/types.ts";
import { makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { AddLayerPage } from "./AddLayerPage.tsx";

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

afterEach(() => {
  vi.unstubAllGlobals();
});

const NEW_ID = "33333333-3333-4333-8333-333333333333";
const created = makeLayer({
  id: NEW_ID,
  slug: "osm",
  title: "Osm",
  kind: "raster",
  sourceType: "remote",
  sourceSchema: null,
  sourceTable: null,
  remote: { protocol: "xyz", proxy: false },
});

const okProbe = (derived: NonNullable<RemoteProbeResult["derived"]> | null): RemoteProbeResult => ({
  probe: { ok: true, status: 200, contentType: "image/png", bytes: 2048, ms: 42, message: "" },
  derived,
});

function renderRemote(routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/layers": { body: { layers: [] } },
    "POST /api/layers/remote": { status: 201, body: { layer: created } },
    ...routes,
  });
  const rendered = renderAt("/layers/new?source=remote", <AddLayerPage />);
  return { ...stub, ...rendered };
}

const step = (name: RegExp) => within(screen.getByRole("region", { name }));
const probes = (calls: { method: string; path: string; body: unknown }[]) =>
  calls.filter((c) => c.path === "/api/remote/probe").map((c) => c.body as RemoteProbeInput);
const createBody = (calls: { method: string; path: string; body: unknown }[]) =>
  calls.find((c) => c.method === "POST" && c.path === "/api/layers/remote")
    ?.body as CreateRemoteLayerInput;

async function choose(protocol: RegExp) {
  await userEvent.click(step(/Protocol/).getByRole("radio", { name: protocol }));
}

async function address(label: string, url: string) {
  const field = step(/Address/).getByLabelText(label);
  await userEvent.clear(field);
  await userEvent.type(
    field,
    url.replace(/[{[]/g, (c) => `${c}${c}`),
  );
}

const testConnection = () =>
  userEvent.click(step(/Address/).getByRole("button", { name: "Test connection" }));
const create = () => userEvent.click(screen.getByRole("button", { name: "Create layer" }));

describe("Add layer › Remote", () => {
  it("adds raster XYZ tiles: test, then create", async () => {
    const { calls, current } = renderRemote({
      "POST /api/remote/probe": {
        body: okProbe({
          kind: "raster",
          urlTemplate: "https://tiles.example.org/{z}/{x}/{y}.png",
          options: { tileSize: 256, attribution: "© Example" },
        }),
      },
    });
    expect(screen.getByRole("button", { name: /Remote source/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await address("URL template", "https://tiles.example.org/{z}/{x}/{y}.png");
    await testConnection();
    const summary = await screen.findByText("Connected");
    expect(summary.parentElement).toHaveTextContent("HTTP 200 · image/png · 2.0 KB · 42 ms");
    expect(probes(calls)).toEqual([
      { protocol: "xyz", url: "https://tiles.example.org/{z}/{x}/{y}.png", proxy: false },
    ]);
    // Prefilled from the address and the test.
    expect(screen.getByLabelText("Title")).toHaveValue("tiles.example.org");
    expect(screen.getByLabelText("Attribution")).toHaveValue("© Example");
    await create();
    await waitFor(() => expect(current()).toBe(`/layers/${NEW_ID}`));
    expect(createBody(calls)).toEqual({
      title: "tiles.example.org",
      protocol: "xyz",
      url: "https://tiles.example.org/{z}/{x}/{y}.png",
      options: { tileSize: 256, attribution: "© Example" },
      proxy: false,
      headerRules: [],
      queryRules: [],
    });
  });

  it("asks before the secret goes to another server of the tiles (D-223)", async () => {
    const at = "https://tiles.example.com";
    const answers = [
      {
        status: 400,
        body: { error: "secret_host_unconfirmed", message: "Another server.", origin: at },
      },
      {
        status: 400,
        body: { error: "secret_host_unconfirmed", message: "Another server.", origin: at },
      },
      { status: 201, body: { layer: created } },
    ];
    const { calls, current } = renderRemote({
      "POST /api/layers/remote": () => answers.shift() ?? { status: 500 },
    });
    await address("URL template", "https://api.example.com/{z}/{x}/{y}.png");
    await create();
    const ask = async () =>
      within(await screen.findByRole("alertdialog", { name: "Send the secret there too?" }));
    expect((await ask()).getByText(at)).toBeInTheDocument();
    await userEvent.click((await ask()).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Another server.")).toBeInTheDocument();
    await create();
    await userEvent.click((await ask()).getByRole("button", { name: "Send it there" }));
    await waitFor(() => expect(current()).toBe(`/layers/${NEW_ID}`));
    const sent = calls.filter((c) => c.path === "/api/layers/remote" && c.method === "POST");
    expect(sent.map((c) => (c.body as CreateRemoteLayerInput).options.secretOrigin)).toEqual([
      undefined,
      undefined,
      at,
    ]);
  });

  it("adds a WMS: picks layers with titles, a style and the format", async () => {
    const { calls } = renderRemote({
      "POST /api/remote/probe": {
        body: okProbe({
          kind: "raster",
          urlTemplate: "https://maps.example.org/wms?SERVICE=WMS",
          options: { wmsVersion: "1.3.0", wmsFormat: "image/png" },
          formats: ["image/png", "image/jpeg"],
          layers: [
            {
              name: "roads",
              title: "Road network",
              styles: [{ name: "night", title: "Night" }],
              supports3857: true,
            },
            { name: "parcels", title: "Parcels", styles: [], supports3857: true },
            { name: "utm", title: "UTM only", supports3857: false },
          ],
        }),
      },
    });
    await choose(/WMS/);
    await address("Service address", "https://maps.example.org/wms");
    await create();
    expect(screen.getByText("Test the connection, then choose at least one layer.")).toBeVisible();
    await testConnection();
    const list = within(await screen.findByRole("list", { name: "WMS layers" }));
    expect(list.getByRole("checkbox", { name: /UTM only/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await userEvent.click(list.getByRole("checkbox", { name: /Road network/ }));
    await chooseOption(list.getByRole("combobox", { name: "Style of roads" }), "Night");
    await chooseOption(screen.getByLabelText("Format"), "image/jpeg");
    expect(screen.getByLabelText("Title")).toHaveValue("Road network");
    await create();
    await waitFor(() => expect(createBody(calls)).toBeDefined());
    expect(createBody(calls)).toMatchObject({
      title: "Road network",
      protocol: "wms",
      url: "https://maps.example.org/wms",
      options: {
        wmsVersion: "1.3.0",
        wmsLayers: ["roads"],
        wmsStyles: ["night"],
        wmsFormat: "image/jpeg",
        tileSize: 256,
      },
    });
  });

  it("adds vector tiles by template with named source layers", async () => {
    const { calls } = renderRemote();
    await choose(/Vector tiles/);
    await address("URL template", "https://tiles.example.org/v/{z}/{x}/{y}.pbf");
    await create();
    expect(screen.getByText("Name at least one source layer.")).toBeVisible();
    await userEvent.type(screen.getByLabelText("Source layers"), "roads, water");
    await userEvent.clear(screen.getByLabelText("Title"));
    await userEvent.type(screen.getByLabelText("Title"), "Basemap vectors");
    await create();
    await waitFor(() => expect(createBody(calls)).toBeDefined());
    expect(createBody(calls)).toMatchObject({
      title: "Basemap vectors",
      protocol: "vector_xyz",
      options: { sourceLayers: ["roads", "water"], tileSize: 512 },
    });
  });

  it.each<[RemoteProtocol, RegExp, string]>([
    ["tilejson", /TileJSON/, "TileJSON address"],
    ["pmtiles", /PMTiles file/, "File address"],
  ])("shows what a %s test found and keeps it", async (protocol, option, label) => {
    const { calls } = renderRemote({
      "POST /api/remote/probe": {
        body: okProbe({
          kind: "vector",
          urlTemplate: "https://tiles.example.org/{z}/{x}/{y}.mvt",
          options: { minZoom: 2, maxZoom: 14, sourceLayers: ["roads", "water"], tileType: "mvt" },
          sourceLayers: ["roads", "water"],
        }),
      },
    });
    await choose(option);
    await address(label, "https://tiles.example.org/data");
    await testConnection();
    const found = within(await screen.findByLabelText("Found"));
    expect(found.getByText("Vector")).toBeInTheDocument();
    expect(found.getByText("2 to 14")).toBeInTheDocument();
    expect(found.getByText("roads, water")).toBeInTheDocument();
    if (protocol === "pmtiles") expect(screen.getByText(/Clients that cannot/)).toBeVisible();
    await create();
    await waitFor(() => expect(createBody(calls)).toBeDefined());
    expect(createBody(calls)).toMatchObject({
      protocol,
      options: { minZoom: 2, maxZoom: 14, sourceLayers: ["roads", "water"], tileSize: 512 },
    });
  });

  it("hides the rules and secret while the proxy is off, and sends them when on", async () => {
    const { calls } = renderRemote({
      "POST /api/remote/probe": { body: okProbe(null) },
    });
    const proxy = step(/Proxy/);
    const toggle = proxy.getByRole("switch", { name: "Proxy through Karta" });
    expect(toggle).not.toBeChecked();
    expect(proxy.getByText(/Browsers read the remote server directly/)).toBeVisible();
    expect(proxy.queryByText("Header rules")).not.toBeInTheDocument();
    expect(proxy.queryByLabelText("Secret")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(proxy.getByText(/Karta fetches the tiles/)).toBeVisible();
    await userEvent.click(proxy.getByRole("button", { name: "Add header rule" }));
    await userEvent.type(proxy.getByLabelText("Header rules: name 1"), "Authorization");
    await userEvent.type(proxy.getByLabelText("Header rules: value 1"), "Bearer {{secret}");
    await userEvent.click(proxy.getByRole("button", { name: "Add parameter rule" }));
    await userEvent.type(proxy.getByLabelText("Query rules: name 1"), "debug");
    await userEvent.click(proxy.getByRole("checkbox", { name: "Remove" }));
    expect(proxy.getByLabelText("Query rules: value 1")).toBeDisabled();
    const secret = proxy.getByLabelText("Secret");
    expect(secret).toHaveAttribute("type", "password");
    expect(secret).toHaveValue("");
    await userEvent.type(secret, "s3cr3t");

    await address("URL template", "https://tiles.example.org/{z}/{x}/{y}.png");
    await testConnection();
    await screen.findByText("Connected");
    const rules = {
      headerRules: [{ name: "Authorization", value: "Bearer {secret}" }],
      queryRules: [{ name: "debug" }],
    };
    expect(probes(calls)[0]).toEqual({
      protocol: "xyz",
      url: "https://tiles.example.org/{z}/{x}/{y}.png",
      proxy: true,
      ...rules,
      secret: "s3cr3t",
    });
    await create();
    await waitFor(() => expect(createBody(calls)).toBeDefined());
    expect(createBody(calls)).toMatchObject({ proxy: true, ...rules, secret: "s3cr3t" });
  });

  it("shows warnings when the proxy is off and the server could not reach the source", async () => {
    renderRemote({
      "POST /api/layers/remote": {
        status: 201,
        body: { layer: created, warnings: ["The server answered 403"] },
      },
    });
    await address("URL template", "https://tiles.example.org/{z}/{x}/{y}.png");
    await create();
    expect(await screen.findByText("The server answered 403")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open Osm" })).toHaveAttribute(
      "href",
      `/layers/${NEW_ID}`,
    );
  });

  it("puts a failed proxied test under the address", async () => {
    renderRemote({
      "POST /api/layers/remote": {
        status: 400,
        body: { error: "probe_failed", message: "The address is on a private network" },
      },
    });
    await userEvent.click(step(/Proxy/).getByRole("switch"));
    await address("URL template", "https://10.0.0.1/{z}/{x}/{y}.png");
    await create();
    const field = step(/Address/);
    expect(await field.findByText("The address is on a private network")).toBeVisible();
  });
});
