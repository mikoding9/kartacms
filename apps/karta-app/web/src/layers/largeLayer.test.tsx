import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job, Layer, LayerBuilds } from "../api/types.ts";
import { findToast, makeLayer, renderAt, stubFetch, UNMANAGED } from "../test/utils.tsx";
import { LargeLayerHint } from "./LargeLayerHint.tsx";
import { LayerDetailPage } from "./LayerDetailPage.tsx";
import { isLargeLive, LARGE_LAYER_BYTES, largeLayerHint, roughCount } from "./largeLayer.ts";

const user = vi.hoisted(() => ({ canAdminister: true, editor: false }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: user.canAdminister ? "admin" : user.editor ? "editor" : "publisher",
    abilities: user.canAdminister
      ? ["administer", "manage_layers"]
      : user.editor
        ? ["edit_features"]
        : ["manage_layers"],
    teams: user.canAdminister ? [] : [{ id: "t-field", name: "Field" }],
  }),
}));
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({ slug }: { slug: string }) => <div data-testid="layer-map">map {slug}</div>,
}));

beforeEach(() => {
  user.canAdminister = true;
  user.editor = false;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const MB = 1024 * 1024;
/** The measured ones: 2.5 million polygons in 790 MB, 200,000 in 63 MB. */
const HUGE = { features: 2_527_807, bytes: 790 * MB };
const large = (overrides: Partial<Layer> = {}) =>
  makeLayer({ sourceType: "upload", dataSize: HUGE, hasRowRules: false, ...overrides });

const ID = makeLayer().id;
const BUILDS = `/api/layers/${ID}/builds`;
const PUBLISH = `/api/layers/${ID}/publish`;
const noBuilds = (overrides: Partial<LayerBuilds> = {}): LayerBuilds => ({
  builds: [],
  currentBuildId: null,
  activeJob: null,
  ...overrides,
});
const buildJob = (overrides: Partial<Job> = {}): Job => ({
  id: "build-job1",
  type: "vector_tile_build",
  status: "queued",
  progress: 0,
  layerId: ID,
  layerIds: [],
  uploadId: null,
  result: null,
  error: null,
  attempts: 0,
  createdAt: "2026-12-26T10:00:00Z",
  startedAt: null,
  finishedAt: null,
  createdBy: { id: "u1", name: "Ada" },
  ...overrides,
});

const WHY = "Read live, it is slow or empty when seen whole.";

describe("the rule for a large live layer", () => {
  it("is about the table's bytes, from 32 MB", () => {
    expect(LARGE_LAYER_BYTES).toBe(32 * MB);
    expect(isLargeLive(large({ dataSize: { features: 100_000, bytes: 32 * MB } }))).toBe(true);
    expect(isLargeLive(large({ dataSize: { features: 100_000, bytes: 32 * MB - 1 } }))).toBe(false);
    // The 200,000 polygons that took 2.2 s a tile.
    expect(isLargeLive(large({ dataSize: { features: 200_704, bytes: 63 * MB } }))).toBe(true);
    // Points are small: 300,000 of them are not yet large.
    expect(isLargeLive(large({ dataSize: { features: 300_000, bytes: 24 * MB } }))).toBe(false);
  });

  it("is for live vector layers of a table or an upload whose size is known", () => {
    expect(isLargeLive(large())).toBe(true);
    expect(isLargeLive(large({ sourceType: "postgis_table" }))).toBe(true);
    expect(isLargeLive(large({ mode: "cached" }))).toBe(false);
    expect(isLargeLive(large({ mode: "published" }))).toBe(false);
    expect(isLargeLive(large({ kind: "raster" }))).toBe(false);
    expect(isLargeLive(large({ sourceType: "remote" }))).toBe(false);
    expect(isLargeLive(large({ dataSize: null }))).toBe(false);
    // An older server, or the map's own copy of a layer.
    expect(isLargeLive({ kind: "vector", sourceType: "upload", mode: "live" })).toBe(false);
    expect(largeLayerHint(large({ mode: "published" }), true)).toBeNull();
  });

  it("rounds the estimate to two digits", () => {
    expect(roughCount(2_527_807)).toBe("2.5 million");
    expect(roughCount(200_704)).toBe("200,000");
    expect(roughCount(1_000_000)).toBe("1 million");
    expect(roughCount(999_900)).toBe("1 million");
    expect(roughCount(12_400_000)).toBe("12 million");
    expect(roughCount(86_499)).toBe("86,000");
    expect(roughCount(1234)).toBe("1,200");
  });

  it("offers publishing to who manages the layer", () => {
    expect(largeLayerHint(large(), true)).toEqual({
      text: `This layer has about 2.5 million features. ${WHY} Publish it to make it fast.`,
      action: "publish",
    });
    // A publisher of a team that manages it may publish it as well.
    expect(largeLayerHint(large(), false)?.action).toBe("publish");
    expect(largeLayerHint(large(), true, "“Parcels”")?.text).toBe(
      `“Parcels” has about 2.5 million features. ${WHY} Publish it to make it fast.`,
    );
  });

  it("leaves the count out when the estimate says nothing", () => {
    expect(largeLayerHint(large({ dataSize: { features: 0, bytes: 64 * MB } }), true)?.text).toBe(
      `This layer is large. ${WHY} Publish it to make it fast.`,
    );
  });

  it("tells the others who can", () => {
    expect(largeLayerHint(large(UNMANAGED), false)).toEqual({
      text: `This layer has about 2.5 million features. ${WHY} Publishing makes it fast. Only admins and the publishers of a team that manages this layer can publish it.`,
      action: "none",
    });
    // Where the page already says who can change the layer.
    expect(largeLayerHint(large(UNMANAGED), false, "This layer", true)?.text).toBe(
      `This layer has about 2.5 million features. ${WHY} Publishing makes it fast.`,
    );
  });

  it("says that publishing removes row rules, and never offers it in one click", () => {
    expect(largeLayerHint(large({ hasRowRules: true }), true)).toEqual({
      text: `This layer has about 2.5 million features. ${WHY} Publishing makes it fast, but removes its row rules.`,
      action: "review",
    });
    // Only an admin may remove a rule (D-055).
    expect(largeLayerHint(large({ hasRowRules: true }), false)).toEqual({
      text: `This layer has about 2.5 million features. ${WHY} Publishing makes it fast, but removes its row rules, and only an admin can do that. Ask an admin.`,
      action: "none",
    });
  });
});

describe("LargeLayerHint", () => {
  it("shows nothing for a small, cached or published layer, and asks for nothing", () => {
    const { calls } = stubFetch({});
    renderAt(
      "/",
      <>
        <LargeLayerHint layer={makeLayer({ dataSize: { features: 500, bytes: MB } })} />
        <LargeLayerHint layer={large({ mode: "published" })} />
        <LargeLayerHint layer={large({ mode: "cached" })} />
      </>,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it("starts the build on a click, and then says that the layer is being published", async () => {
    let started = false;
    const { calls } = stubFetch({
      [`GET ${BUILDS}`]: () => ({
        body: noBuilds(started ? { activeJob: buildJob({ status: "running" }) } : {}),
      }),
      [`POST ${PUBLISH}`]: () => {
        started = true;
        return { status: 202, body: { job: buildJob() } };
      },
    });
    renderAt("/", <LargeLayerHint layer={large()} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      `This layer has about 2.5 million features. ${WHY} Publish it to make it fast.`,
    );
    // Nothing is switched without the click.
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    await userEvent.click(await screen.findByRole("button", { name: "Publish this layer" }));
    expect(calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body])).toEqual([
      [PUBLISH, {}],
    ]);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "This layer is being published. Until that is done it is read live, and is slow or empty when seen whole.",
    );
    expect(screen.getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      "/jobs/build-job1",
    );
    expect(screen.queryByRole("button", { name: "Publish this layer" })).not.toBeInTheDocument();
  });

  it("does not offer a build that already runs", async () => {
    stubFetch({ [`GET ${BUILDS}`]: { body: noBuilds({ activeJob: buildJob() }) } });
    renderAt("/", <LargeLayerHint layer={large()} />);
    expect(await screen.findByRole("link", { name: "Open the job" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish this layer" })).not.toBeInTheDocument();
  });

  it("says why the server refused", async () => {
    stubFetch({
      [`GET ${BUILDS}`]: { body: noBuilds() },
      [`POST ${PUBLISH}`]: {
        status: 403,
        body: { error: "manage_required", message: "Not yours." },
      },
    });
    renderAt("/", <LargeLayerHint layer={large()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Publish this layer" }));
    expect(
      await findToast("None of your teams manages this layer any more. Reload the page."),
    ).toBeInTheDocument();
  });

  it("asks about the teams when a row rule was added meanwhile", async () => {
    const { calls } = stubFetch({
      [`GET ${BUILDS}`]: { body: noBuilds() },
      [`GET /api/layers/${ID}/permissions`]: { body: { permissions: [] } },
      [`POST ${PUBLISH}`]: {
        status: 409,
        body: {
          error: "row_rules_present",
          message: "Row rules.",
          teams: [{ id: "t-field", name: "Field" }],
        },
      },
    });
    renderAt("/", <LargeLayerHint layer={large()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Publish this layer" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Publish and remove the row rules?",
    });
    expect(within(dialog).getByText("Field")).toBeInTheDocument();
    // Asked, not done: one refused request, and none that drops the rules.
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{}]);
  });

  it("sends a layer with row rules to the Publishing tab, without a button", async () => {
    const { calls } = stubFetch({ [`GET ${BUILDS}`]: { body: noBuilds() } });
    renderAt("/", <LargeLayerHint layer={large({ hasRowRules: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Publishing makes it fast, but removes its row rules.",
    );
    expect(screen.getByRole("link", { name: "Open Publishing" })).toHaveAttribute(
      "href",
      `/layers/${ID}/publishing`,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("gives someone who can't publish the sentence only", () => {
    user.canAdminister = false;
    const { calls } = stubFetch({});
    renderAt("/", <LargeLayerHint layer={large(UNMANAGED)} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Only admins and the publishers of a team that manages this layer can publish it.",
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    // The builds are for who manages the layer.
    expect(calls).toEqual([]);
  });

  it("is a line with a link-like button in the map editor", async () => {
    stubFetch({ [`GET ${BUILDS}`]: { body: noBuilds() } });
    renderAt("/", <LargeLayerHint layer={large()} variant="line" />);
    const line = screen.getByRole("status");
    expect(line.tagName).toBe("P");
    expect(
      await within(line).findByRole("button", { name: "Publish this layer" }),
    ).toBeInTheDocument();
  });
});

describe("on the layer's page", () => {
  const PATH = `/api/layers/${ID}`;

  it("stands above the map of the overview", async () => {
    stubFetch({
      [`GET ${PATH}`]: { body: { layer: large() } },
      [`GET ${BUILDS}`]: { body: noBuilds() },
    });
    renderAt(`/layers/${ID}`, <LayerDetailPage id={ID} />);
    const hint = await screen.findByText(/has about 2.5 million features/);
    const map = await screen.findByTestId("layer-map");
    expect(hint.compareDocumentPosition(map) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: "Publish this layer" })).toBeInTheDocument();
  });

  it("says who can publish only once to someone who can't manage the layer", async () => {
    user.canAdminister = false;
    user.editor = true;
    stubFetch({ [`GET ${PATH}`]: { body: { layer: large(UNMANAGED) } } });
    renderAt(`/layers/${ID}`, <LayerDetailPage id={ID} />);
    const hint = await screen.findByText(/has about 2.5 million features/);
    expect(hint).toHaveTextContent(
      `This layer has about 2.5 million features. ${WHY} Publishing makes it fast.`,
    );
    expect(hint).not.toHaveTextContent("Only admins");
    // The page's own notice says it, once.
    expect(screen.getAllByText(/Only admins and the publishers of a team/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Publish this layer" })).not.toBeInTheDocument();
  });

  it("on the Publishing tab, opens the Publish section for a layer with row rules", async () => {
    const { calls } = stubFetch({
      [`GET ${PATH}`]: { body: { layer: large({ hasRowRules: true }) } },
      [`GET ${PATH}/cache`]: {
        body: {
          cache: {
            tiles: 0,
            bytes: 0,
            currentTiles: 0,
            oldest: null,
            newest: null,
            lastPurge: null,
          },
        },
      },
      [`GET ${BUILDS}`]: { body: noBuilds() },
    });
    renderAt(`/layers/${ID}/publishing`, <LayerDetailPage id={ID} tab="publishing" />);
    await userEvent.click(await screen.findByRole("button", { name: "Choose Published" }));
    expect(await screen.findByRole("region", { name: "Publish" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Published/ })).toBeChecked();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
