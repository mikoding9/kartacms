/** The D-086 confirmation: switching to cached, publishing and making public, when row rules exist. */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Layer, LayerPermissions } from "../api/types.ts";
import { LayerDetailPage } from "../layers/LayerDetailPage.tsx";
import {
  findToast,
  makeLayer,
  renderAt,
  type StubRequest,
  type StubRoutes,
  stubFetch,
} from "../test/utils.tsx";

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
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: () => <div data-testid="layer-map" />,
}));

afterEach(() => vi.unstubAllGlobals());

const layer = makeLayer();
const PATH = `/api/layers/${layer.id}`;

const ROWS_PRESENT = {
  status: 409,
  body: {
    error: "row_rules_present",
    message: "The layer has row rules.",
    teams: [
      { id: "r-viewer", name: "Viewer" },
      { id: "r-staff", name: "Staff" },
    ],
  },
};

const WITH_RULES: LayerPermissions = {
  permissions: [
    {
      id: "p1",
      teamId: "r-viewer",
      teamName: "Viewer",
      layerId: layer.id,
      layerSlug: layer.slug,
      layerTitle: layer.title,
      export: false,
      write: false,
      manage: false,
      rowFilter: { attr: "name", op: "eq", value: "West" },
      rowFilterText: "name is “West”",
      ruleFits: true,
      createdAt: "",
      updatedAt: "",
    },
  ],
  rowRules: { allowed: true, reason: null },
};

/** Answers 409 until the request says dropRowRules, then `ok`. */
function refusesWithoutDrop(
  ok: (body: Record<string, unknown>) => { status?: number; body: unknown },
) {
  return ({ body }: StubRequest) => {
    const sent = body as Record<string, unknown>;
    return sent.dropRowRules ? ok(sent) : ROWS_PRESENT;
  };
}

function render(tab: "overview" | "publishing", routes: StubRoutes) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { layer } },
    [`GET ${PATH}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
    [`GET ${PATH}/cache`]: {
      body: {
        cache: { tiles: 0, bytes: 0, currentTiles: 0, oldest: null, newest: null, lastPurge: null },
      },
    },
    [`GET ${PATH}/builds`]: { body: { builds: [], currentBuildId: null, activeJob: null } },
    ...routes,
  });
  const rendered = renderAt(
    tab === "overview" ? `/layers/${layer.id}` : `/layers/${layer.id}/publishing`,
    <LayerDetailPage id={layer.id} tab={tab} />,
  );
  return { ...stub, ...rendered };
}

const sent = (calls: StubRequest[], method: string, path: string) =>
  calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);

describe("Removing row rules (D-086)", () => {
  it("asks on a 409 when switching to cached, then retries with the teams given whole read", async () => {
    const { calls } = render("publishing", {
      [`PATCH ${PATH}`]: refusesWithoutDrop((body) => ({
        body: { layer: { ...layer, mode: body.mode as Layer["mode"], cacheMaxAgeSeconds: 3600 } },
      })),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = within(screen.getByRole("region", { name: "Mode" }));
    await userEvent.click(mode.getByRole("radio", { name: /Cached/ }));
    await userEvent.click(mode.getByRole("button", { name: "Save" }));

    const dialog = await screen.findByRole("alertdialog", {
      name: "Switch to Cached and remove the row rules?",
    });
    const list = within(within(dialog).getByRole("list", { name: "Teams with row rules" }));
    expect(list.getByText("Viewer")).toBeInTheDocument();
    expect(list.getByText("Staff")).toBeInTheDocument();
    expect(dialog).toHaveTextContent(/loses access to the layer/);
    const viewer = within(dialog).getByRole("checkbox", {
      name: "Give Viewer whole-layer read instead",
    });
    // Fail closed: nobody keeps access unless the admin says so.
    expect(viewer).not.toBeChecked();
    await userEvent.click(viewer);
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove rules and switch" }));

    await vi.waitFor(() =>
      expect(sent(calls, "PATCH", PATH)).toEqual([
        { mode: "cached", cacheMaxAgeSeconds: 3600 },
        {
          mode: "cached",
          cacheMaxAgeSeconds: 3600,
          dropRowRules: true,
          wholeLayerRead: ["r-viewer"],
        },
      ]),
    );
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("asks before the first request when the layer's permissions show rules", async () => {
    const { calls } = render("publishing", {
      [`GET ${PATH}/permissions`]: { body: WITH_RULES },
      [`PATCH ${PATH}`]: refusesWithoutDrop(() => ({
        body: { layer: { ...layer, mode: "cached", cacheMaxAgeSeconds: 3600 } },
      })),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = within(screen.getByRole("region", { name: "Mode" }));
    await userEvent.click(mode.getByRole("radio", { name: /Cached/ }));
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Reads rows where name is “West”");
    expect(sent(calls, "PATCH", PATH)).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove rules and switch" }));
    await vi.waitFor(() =>
      expect(sent(calls, "PATCH", PATH)).toEqual([
        { mode: "cached", cacheMaxAgeSeconds: 3600, dropRowRules: true, wholeLayerRead: [] },
      ]),
    );
  });

  it("asks when publishing, and retries the publish with the fields", async () => {
    const { calls } = render("publishing", {
      [`POST ${PATH}/publish`]: refusesWithoutDrop(() => ({
        status: 202,
        body: {
          job: {
            id: "j1",
            type: "vector_tile_build",
            status: "queued",
            progress: 0,
            layerId: layer.id,
            uploadId: null,
            result: null,
            error: null,
            attempts: 0,
            createdAt: "2026-12-21T10:00:00Z",
            startedAt: null,
            finishedAt: null,
            createdBy: { id: "u1", name: "Ada" },
          },
        },
      })),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(
      within(screen.getByRole("region", { name: "Mode" })).getByRole("radio", {
        name: /Published/,
      }),
    );
    const publish = within(await screen.findByRole("region", { name: "Publish" }));
    await userEvent.click(publish.getByRole("button", { name: "Publish" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Publish and remove the row rules?",
    });
    await userEvent.click(
      within(dialog).getByRole("checkbox", { name: "Give Staff whole-layer read instead" }),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove rules and publish" }));
    await vi.waitFor(() =>
      expect(sent(calls, "POST", `${PATH}/publish`)).toEqual([
        { maxZoom: 14 },
        { maxZoom: 14, dropRowRules: true, wholeLayerRead: ["r-staff"] },
      ]),
    );
    expect(await publish.findByText("Queued")).toBeInTheDocument();
  });

  it("explains that making the layer public removes the rules, with no whole-read choice", async () => {
    const { calls } = render("overview", {
      [`PATCH ${PATH}`]: refusesWithoutDrop(() => ({
        body: { layer: { ...layer, visibility: "public" } },
      })),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(
      within(screen.getByRole("region", { name: "Visibility" })).getByRole("radio", {
        name: /Public/,
      }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Make the layer public and remove the row rules?",
    });
    expect(dialog).toHaveTextContent(/Everyone reads a public layer whole/);
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Remove rules and make public" }),
    );
    await vi.waitFor(() =>
      expect(sent(calls, "PATCH", PATH)).toEqual([
        { visibility: "public" },
        { visibility: "public", dropRowRules: true },
      ]),
    );
  });

  it("changes nothing when the dialog is cancelled", async () => {
    const { calls } = render("overview", { [`PATCH ${PATH}`]: ROWS_PRESENT });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(
      within(screen.getByRole("region", { name: "Visibility" })).getByRole("radio", {
        name: /Public/,
      }),
    );
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(sent(calls, "PATCH", PATH)).toHaveLength(1);
    expect(
      within(screen.getByRole("region", { name: "Visibility" })).getByRole("radio", {
        name: /Private/,
      }),
    ).toBeChecked();
  });
});
