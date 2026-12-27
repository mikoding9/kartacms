import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Build, Job, Layer, LayerBuilds, LayerCacheStats } from "../api/types.ts";
import {
  findToast,
  makeLayer,
  renderAt,
  type StubRoutes,
  stubFetch,
  UNMANAGED,
} from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { LayerDetailPage } from "./LayerDetailPage.tsx";
import {
  ageChoiceFor,
  ageSeconds,
  defaultMaxZoom,
  formatDuration,
  maxZoomCap,
} from "./PublishingTab.tsx";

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

const ID = makeLayer().id;
const PATH = `/api/layers/${ID}`;
const CACHE = `${PATH}/cache`;
const BUILDS = `${PATH}/builds`;
const PUBLISH = `${PATH}/publish`;

beforeEach(() => {
  user.canAdminister = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function stats(overrides: Partial<LayerCacheStats> = {}): { cache: LayerCacheStats } {
  return {
    cache: {
      tiles: 0,
      bytes: 0,
      currentTiles: 0,
      oldest: null,
      newest: null,
      lastPurge: null,
      ...overrides,
    },
  };
}

function purgeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "purge1",
    type: "tile_cache_purge",
    status: "succeeded",
    progress: 1,
    layerId: ID,
    layerIds: [],
    uploadId: null,
    result: { deleted: 1234, layers: 1 },
    error: null,
    attempts: 1,
    createdAt: "2026-12-21T10:00:00Z",
    startedAt: "2026-12-21T10:00:01Z",
    finishedAt: "2026-12-21T10:00:02Z",
    createdBy: { id: "u1", name: "Ada" },
    ...overrides,
  };
}

function makeBuild(overrides: Partial<Build> = {}): Build {
  return {
    id: "b2",
    format: "pmtiles",
    size: 5 * 1024 * 1024,
    minZoom: 0,
    maxZoom: 12,
    bounds: [-10, -10, 10, 10],
    jobId: "build-job2",
    createdAt: "2026-12-21T09:00:00Z",
    supersededAt: null,
    ...overrides,
  };
}

function buildJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "build-job3",
    type: "vector_tile_build",
    status: "queued",
    progress: 0,
    layerId: ID,
    layerIds: [],
    uploadId: null,
    result: null,
    error: null,
    attempts: 0,
    createdAt: "2026-12-21T10:00:00Z",
    startedAt: null,
    finishedAt: null,
    createdBy: { id: "u1", name: "Ada" },
    ...overrides,
  };
}

function noBuilds(overrides: Partial<LayerBuilds> = {}): LayerBuilds {
  return { builds: [], currentBuildId: null, activeJob: null, ...overrides };
}

/** A published layer serving b2 (zooms 0–12), which replaced b1. */
const PUBLISHED = makeLayer({ mode: "published", currentBuildId: "b2" });
const PUBLISHED_BUILDS: LayerBuilds = {
  builds: [
    makeBuild(),
    makeBuild({
      id: "b1",
      jobId: "build-job1",
      size: 1024,
      maxZoom: 10,
      createdAt: "2026-12-20T09:00:00Z",
      supersededAt: "2026-12-21T09:00:00Z",
    }),
  ],
  currentBuildId: "b2",
  activeJob: null,
};

function renderTab(layer: Layer, routes: StubRoutes = {}) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { layer } },
    [`GET ${CACHE}`]: { body: stats() },
    [`GET ${BUILDS}`]: { body: noBuilds() },
    ...routes,
  });
  const rendered = renderAt(
    `/layers/${layer.id}/publishing`,
    <LayerDetailPage id={layer.id} tab="publishing" />,
  );
  return { ...stub, ...rendered };
}

const modeSection = () => within(screen.getByRole("region", { name: "Mode" }));
const patches = (calls: { method: string; body: unknown }[]) =>
  calls.filter((c) => c.method === "PATCH").map((c) => c.body);

describe("maximum age helpers", () => {
  it("starts from a preset, the default, or a custom value in its largest whole unit", () => {
    expect(ageChoiceFor(null).choice).toBe("3600");
    expect(ageChoiceFor(86400).choice).toBe("86400");
    expect(ageChoiceFor(7200)).toEqual({ choice: "custom", amount: "2", unit: "hours" });
    expect(ageChoiceFor(172800)).toEqual({ choice: "custom", amount: "2", unit: "days" });
    expect(ageChoiceFor(90)).toEqual({ choice: "custom", amount: "1.5", unit: "minutes" });
  });

  it("validates a custom maximum age from 1 minute to 30 days", () => {
    const custom = (amount: string, unit: "minutes" | "hours" | "days") =>
      ageSeconds({ choice: "custom", amount, unit });
    expect(custom("1", "minutes")).toEqual({ seconds: 60 });
    expect(custom("30", "days")).toEqual({ seconds: 2592000 });
    expect(custom("1.5", "hours")).toEqual({ seconds: 5400 });
    expect(custom("", "minutes")).toEqual({ error: "Enter a number." });
    expect(custom("-2", "hours")).toEqual({ error: "Enter a number greater than 0." });
    expect(custom("0.5", "minutes")).toHaveProperty("error");
    expect(custom("31", "days")).toHaveProperty("error");
    expect(ageSeconds({ choice: "300", amount: "", unit: "hours" })).toEqual({ seconds: 300 });
  });

  it("formats durations", () => {
    expect(formatDuration(3600)).toBe("1 hour");
    expect(formatDuration(5400)).toBe("90 minutes");
    expect(formatDuration(604800)).toBe("7 days");
    expect(formatDuration(90)).toBe("90 seconds");
  });
});

describe("Publishing tab", () => {
  it("is a tab of every layer, after Styles", async () => {
    renderTab(makeLayer());
    const nav = await screen.findByRole("navigation", { name: "Layer sections" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "Overview",
      "Data",
      "Fields",
      "Styles",
      "Publishing",
      "Permissions",
    ]);
    expect(within(nav).getByRole("link", { name: "Publishing" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows a live layer with no cache or publish section", async () => {
    const { calls } = renderTab(makeLayer());
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    expect(mode.getByRole("radio", { name: /Live/ })).toBeChecked();
    expect(mode.getByRole("radio", { name: /Cached/ })).toBeEnabled();
    const published = mode.getByRole("radio", { name: /Published/ });
    expect(published).toBeEnabled();
    expect(published).toHaveAccessibleDescription(
      "Tiles come from a file built from the data. Edits show after a rebuild.",
    );
    expect(mode.getByText(/Edits show at once/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Publish" })).not.toBeInTheDocument();
    expect(mode.queryByLabelText("Maximum age")).not.toBeInTheDocument();
    expect(mode.getByRole("button", { name: "Save" })).toBeDisabled();
    await vi.waitFor(() => expect(calls.some((c) => c.path === CACHE)).toBe(true));
    expect(screen.queryByRole("region", { name: "Cache" })).not.toBeInTheDocument();
  });

  it("is hidden for remote layers, which show the overview instead", async () => {
    const { calls } = renderTab(
      makeLayer({
        sourceType: "remote",
        sourceSchema: null,
        sourceTable: null,
        remote: { protocol: "xyz", proxy: false, url: "https://tiles.example.org/{z}/{x}/{y}.png" },
      }),
    );
    await screen.findByRole("heading", { name: "Country borders" });
    const tabs = within(screen.getByRole("navigation", { name: "Layer sections" }));
    expect(tabs.queryByRole("link", { name: "Publishing" })).not.toBeInTheDocument();
    expect(tabs.getByRole("link", { name: "Overview" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("region", { name: "Mode" })).not.toBeInTheDocument();
    expect(calls.some((c) => c.path === BUILDS || c.path === CACHE)).toBe(false);
  });

  it("switches to cached with the 1 hour default", async () => {
    const { calls } = renderTab(makeLayer(), {
      [`PATCH ${PATH}`]: ({ body }) => ({
        body: { layer: makeLayer(body as Partial<Layer>) },
      }),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    await userEvent.click(mode.getByRole("radio", { name: /Cached/ }));
    const age = mode.getByLabelText("Maximum age");
    expect(age).toHaveTextContent("1 hour (default)");
    expect(age).toHaveAccessibleDescription("Edits made outside Karta show within this time.");
    expect(mode.getByText(/redrawn after the maximum age/)).toBeInTheDocument();
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ mode: "cached", cacheMaxAgeSeconds: 3600 }]);
    // Now cached: the cache section appears and the header badge follows.
    expect(await screen.findByRole("region", { name: "Cache" })).toBeInTheDocument();
    expect(screen.getAllByText("Cached").length).toBeGreaterThan(0);
  });

  it("validates a custom maximum age before sending, then sends only the change", async () => {
    const cached = makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 });
    const { calls } = renderTab(cached, {
      [`PATCH ${PATH}`]: ({ body }) => ({
        body: { layer: { ...cached, ...(body as Partial<Layer>) } },
      }),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    expect(mode.getByRole("button", { name: "Save" })).toBeDisabled();
    await chooseOption(mode.getByLabelText("Maximum age"), "Custom");
    const amount = mode.getByLabelText("Custom maximum age");
    await userEvent.clear(amount);
    await userEvent.type(amount, "31");
    await chooseOption(mode.getByLabelText("Unit"), "days");
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(mode.getByText("Enter a maximum age from 1 minute to 30 days.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([]);

    await userEvent.clear(amount);
    await userEvent.type(amount, "90");
    await chooseOption(mode.getByLabelText("Unit"), "minutes");
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ cacheMaxAgeSeconds: 5400 }]);
  });

  it("picks a preset", async () => {
    const cached = makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 });
    const { calls } = renderTab(cached, {
      [`PATCH ${PATH}`]: ({ body }) => ({
        body: { layer: { ...cached, ...(body as Partial<Layer>) } },
      }),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    await chooseOption(mode.getByLabelText("Maximum age"), "7 days");
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ cacheMaxAgeSeconds: 604800 }]);
  });

  it("says the cached tiles are removed when leaving cached mode", async () => {
    const cached = makeLayer({ mode: "cached", cacheMaxAgeSeconds: 300 });
    const { calls } = renderTab(cached, {
      [`PATCH ${PATH}`]: ({ body }) => ({
        body: { layer: { ...cached, ...(body as Partial<Layer>) } },
      }),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    expect(mode.getByLabelText("Maximum age")).toHaveTextContent("5 minutes");
    await userEvent.click(mode.getByRole("radio", { name: /Live/ }));
    expect(mode.getByText(/its cached tiles are removed/)).toBeInTheDocument();
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ mode: "live" }]);
  });

  it("shows the server's error codes", async () => {
    renderTab(makeLayer(), {
      [`PATCH ${PATH}`]: {
        status: 400,
        body: { error: "mode_not_supported", message: "Not cacheable." },
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    await userEvent.click(mode.getByRole("radio", { name: /Cached/ }));
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(
      await findToast(
        "This layer cannot be cached. Only vector layers from a table or an uploaded file can.",
      ),
    ).toBeInTheDocument();
  });

  it("puts a refused maximum age on the field", async () => {
    renderTab(makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 }), {
      [`PATCH ${PATH}`]: {
        status: 400,
        body: { error: "invalid_cache_max_age", message: "Out of range." },
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    await chooseOption(mode.getByLabelText("Maximum age"), "5 minutes");
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(
      await mode.findByText("Enter a maximum age from 1 minute to 30 days."),
    ).toBeInTheDocument();
  });

  it("shows the cache statistics and the last purge", async () => {
    renderTab(makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 }), {
      [`GET ${CACHE}`]: {
        body: stats({
          tiles: 1500,
          currentTiles: 1200,
          bytes: 3 * 1024 * 1024,
          oldest: "2026-12-20T10:00:00Z",
          newest: "2026-12-21T09:00:00Z",
          lastPurge: purgeJob(),
        }),
      },
    });
    const cache = within(await screen.findByRole("region", { name: "Cache" }));
    expect(await cache.findByText("3 MB")).toBeInTheDocument();
    expect(cache.getByText((1500).toLocaleString())).toBeInTheDocument();
    expect(cache.getByText((1200).toLocaleString())).toBeInTheDocument();
    expect(cache.getByText(/redrawn after 1 hour/)).toBeInTheDocument();
    // Relative times, with the exact time on hover.
    const oldest = screen
      .getByRole("region", { name: "Cache" })
      .querySelector('time[datetime="2026-12-20T10:00:00Z"]');
    expect(oldest).toHaveAttribute("title", expect.stringContaining("2026"));
    expect(cache.getByText("Succeeded")).toBeInTheDocument();
    expect(cache.getByText(`Deleted ${(1234).toLocaleString()} tiles`)).toBeInTheDocument();
    expect(cache.getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      "/jobs/purge1",
    );
  });

  it("shows a live layer's leftover tiles", async () => {
    renderTab(makeLayer(), {
      [`GET ${CACHE}`]: { body: stats({ tiles: 3, bytes: 100 }) },
    });
    const cache = within(await screen.findByRole("region", { name: "Cache" }));
    expect(cache.getByText(/They are removed soon/)).toBeInTheDocument();
  });

  it("empties the cache after confirmation and polls until the purge is done", async () => {
    let purge: Job | null = null;
    const { calls } = renderTab(makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 }), {
      [`GET ${CACHE}`]: () => {
        // After the DELETE, the next poll finds the purge done and the cache empty.
        if (purge) return { body: stats({ lastPurge: purgeJob({ result: { deleted: 2 } }) }) };
        return { body: stats({ tiles: 2, bytes: 2048, currentTiles: 2 }) };
      },
      [`DELETE ${CACHE}`]: () => {
        purge = purgeJob({ status: "queued", result: null, finishedAt: null });
        return { status: 202, body: { job: purge } };
      },
    });
    const cache = within(await screen.findByRole("region", { name: "Cache" }));
    await vi.waitFor(() =>
      expect(cache.getByRole("button", { name: "Empty the cache" })).toBeEnabled(),
    );
    await userEvent.click(cache.getByRole("button", { name: "Empty the cache" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "This only frees space. Tiles are drawn again when they are next requested.",
    );
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Empty the cache" }));
    expect(await cache.findByText("Queued")).toBeInTheDocument();
    expect(cache.getByText(/Removing tiles/)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "DELETE" && c.path === CACHE)).toHaveLength(1);
    // The 2 s poll picks up the finished purge.
    expect(await cache.findByText("Deleted 2 tiles", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(cache.queryByText(/Removing tiles/)).not.toBeInTheDocument();
  });

  it("is not shown to non-admins, who get the overview instead (D-085)", async () => {
    user.canAdminister = false;
    const { calls } = renderTab(
      makeLayer({ ...UNMANAGED, mode: "cached", cacheMaxAgeSeconds: 86400 }),
    );
    await screen.findByRole("heading", { name: "Country borders" });
    const nav = screen.getByRole("navigation", { name: "Layer sections" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Overview", "Data", "Styles"]);
    expect(screen.queryByRole("region", { name: "Mode" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Details" })).toBeInTheDocument();
    expect(calls.some((c) => c.path === CACHE)).toBe(false);
    expect(calls.some((c) => c.path === BUILDS)).toBe(false);
  });
});

describe("Refresh on a cached layer", () => {
  it("says cached tiles are drawn again", async () => {
    const cached = makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 });
    stubFetch({
      [`GET ${PATH}`]: { body: { layer: cached } },
      [`GET ${PATH}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
      [`POST ${PATH}/refresh`]: { body: { layer: { ...cached, revision: 4 } } },
      [`GET ${CACHE}`]: { body: stats() },
    });
    renderAt(`/layers/${ID}`, <LayerDetailPage id={ID} />);
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(
      await screen.findByText(/now at revision 4; cached tiles are drawn again/),
    ).toBeInTheDocument();
  });
});

describe("build zoom helpers", () => {
  it("caps the maximum zoom at 16 and defaults to 14 or the current build's", () => {
    expect(maxZoomCap({ maxZoom: 22 })).toBe(16);
    expect(maxZoomCap({ maxZoom: 12 })).toBe(12);
    expect(defaultMaxZoom({ minZoom: 0, maxZoom: 22 }, null)).toBe(14);
    expect(defaultMaxZoom({ minZoom: 0, maxZoom: 10 }, null)).toBe(10);
    expect(defaultMaxZoom({ minZoom: 0, maxZoom: 22 }, { maxZoom: 16 })).toBe(16);
    // A current build outside today's range is pulled back into it.
    expect(defaultMaxZoom({ minZoom: 3, maxZoom: 8 }, { maxZoom: 12 })).toBe(8);
    expect(defaultMaxZoom({ minZoom: 15, maxZoom: 22 }, null)).toBe(15);
  });
});

describe("Publishing", () => {
  const publishSection = async () => within(await screen.findByRole("region", { name: "Publish" }));

  it("shows the publish section when Published is chosen, without saving", async () => {
    const { calls } = renderTab(makeLayer({ minZoom: 2, maxZoom: 22 }));
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    await userEvent.click(mode.getByRole("radio", { name: /Published/ }));
    expect(mode.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(mode.getByText(/Publish the layer to switch it/)).toBeInTheDocument();
    const publish = await publishSection();
    const zoom = publish.getByLabelText("Build tiles up to zoom");
    expect(zoom).toHaveTextContent("14");
    expect(zoom).toHaveAccessibleDescription("Maps zoom in past it by enlarging the last tiles.");
    await userEvent.click(zoom);
    const values = (await screen.findAllByRole("option")).map((option) => option.textContent);
    await userEvent.keyboard("{Escape}");
    expect(values[0]).toBe("2");
    expect(values.at(-1)).toBe("16");
    expect(publish.getByRole("button", { name: "Publish" })).toBeEnabled();
    expect(publish.queryByRole("textbox", { name: "File address" })).not.toBeInTheDocument();
    expect(patches(calls)).toEqual([]);
  });

  it("publishes with the chosen zoom, polls the build and reloads the layer when it is done", async () => {
    let layer = makeLayer();
    let polls = 0;
    let started = false;
    const { calls } = renderTab(layer, {
      [`GET ${PATH}`]: () => ({ body: { layer } }),
      [`GET ${BUILDS}`]: () => {
        if (!started) return { body: noBuilds() };
        polls += 1;
        if (polls < 2) {
          return {
            body: noBuilds({ activeJob: buildJob({ status: "running", progress: 0.4 }) }),
          };
        }
        // The build is done: the layer is now published.
        layer = { ...PUBLISHED };
        return {
          body: {
            builds: [makeBuild({ jobId: "build-job3", maxZoom: 12 })],
            currentBuildId: "b2",
            activeJob: null,
          },
        };
      },
      [`POST ${PUBLISH}`]: () => {
        started = true;
        return { status: 202, body: { job: buildJob() } };
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(modeSection().getByRole("radio", { name: /Published/ }));
    const publish = await publishSection();
    await chooseOption(publish.getByLabelText("Build tiles up to zoom"), "12");
    await userEvent.click(publish.getByRole("button", { name: "Publish" }));
    expect(
      calls.filter((c) => c.method === "POST" && c.path === PUBLISH).map((c) => c.body),
    ).toEqual([{ maxZoom: 12 }]);
    expect(await publish.findByText("Queued")).toBeInTheDocument();
    expect(publish.getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      "/jobs/build-job3",
    );
    expect(publish.getByRole("button", { name: /Publish/ })).toBeDisabled();
    // The 2 s poll sees it running, then done.
    expect(
      await publish.findByRole("progressbar", { name: "Job progress" }, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "Rebuild" }, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "File address" })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(modeSection().getByRole("radio", { name: /Published/ })).toBeChecked(),
    );
    expect(patches(calls)).toEqual([]);
  }, 10000);

  it("shows the server's publish errors", async () => {
    let reply = { error: "invalid_max_zoom", message: "Bad zoom." };
    renderTab(makeLayer(), {
      [`POST ${PUBLISH}`]: () => ({ status: 400, body: reply }),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    await userEvent.click(modeSection().getByRole("radio", { name: /Published/ }));
    const publish = await publishSection();
    await userEvent.click(publish.getByRole("button", { name: "Publish" }));
    expect(await publish.findByText("Choose a maximum zoom from 0 to 14.")).toBeInTheDocument();
    reply = { error: "mode_not_supported", message: "No." };
    await userEvent.click(publish.getByRole("button", { name: "Publish" }));
    expect(await publish.findByRole("alert")).toHaveTextContent(
      "This layer cannot be published. Only vector layers from a table or an uploaded file can.",
    );
  });

  it("shows a published layer's current build, its file and the history", async () => {
    renderTab(PUBLISHED, { [`GET ${BUILDS}`]: { body: PUBLISHED_BUILDS } });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(modeSection().getByRole("radio", { name: /Published/ })).toBeChecked();
    const publish = await publishSection();
    expect(await publish.findByRole("button", { name: "Rebuild" })).toBeEnabled();
    // The current build's maximum zoom is the starting choice.
    expect(publish.getByLabelText("Build tiles up to zoom")).toHaveTextContent("12");
    expect(publish.getByText("5 MB")).toBeInTheDocument();
    expect(publish.getByText("0–12")).toBeInTheDocument();
    const file = publish.getByRole("textbox", { name: "File address" });
    expect(file).toHaveValue(`${window.location.origin}/pub/layers/country-borders/build.pmtiles`);
    expect(file).toHaveAccessibleDescription(
      "For clients that read PMTiles files. Private layers need a tile token or key.",
    );

    const history = within(screen.getByRole("table", { name: "Build history" }));
    const rows = history.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    const [first, second] = rows.map((row) => within(row as HTMLElement));
    expect(first?.getByText("Current")).toBeInTheDocument();
    expect(first?.getByRole("link")).toHaveAttribute("href", "/jobs/build-job2");
    expect(second?.getByText(/Replaced/)).toBeInTheDocument();
    expect(second?.getByText("1 KB")).toBeInTheDocument();
    expect(second?.getByText("0–10")).toBeInTheDocument();
    expect(second?.getByRole("link")).toHaveAttribute("href", "/jobs/build-job1");
  });

  it("shows a failed build's error, and keeps the layer as it was", async () => {
    const message =
      "The worker cannot read public.country_borders. The database owner must grant SELECT on it to karta_worker.";
    renderTab(makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 }), {
      [`GET ${BUILDS}`]: {
        body: noBuilds({ activeJob: buildJob({ status: "failed", error: message }) }),
      },
    });
    await screen.findByRole("heading", { name: "Country borders" });
    expect(modeSection().getByRole("radio", { name: /Cached/ })).toBeChecked();
    await userEvent.click(modeSection().getByRole("radio", { name: /Published/ }));
    const publish = await publishSection();
    expect(await publish.findByText("Failed")).toBeInTheDocument();
    expect(publish.getByRole("alert")).toHaveTextContent(message);
    expect(publish.getByRole("button", { name: "Publish" })).toBeEnabled();
  });

  it("cancels a running build after confirmation", async () => {
    let job = buildJob({ status: "running", progress: 0.5 });
    const { calls } = renderTab(PUBLISHED, {
      [`GET ${BUILDS}`]: () => ({ body: { ...PUBLISHED_BUILDS, activeJob: job } }),
      "POST /api/jobs/build-job3/cancel": () => {
        job = { ...job, status: "cancelled" };
        return { body: { job } };
      },
    });
    const publish = await publishSection();
    await userEvent.click(await publish.findByRole("button", { name: "Cancel build" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("The build stops. The layer is served as before.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel build" }));
    expect(await publish.findByText("Cancelled")).toBeInTheDocument();
    expect(publish.getByText(/The build was cancelled/)).toBeInTheDocument();
    expect(calls.filter((c) => c.path === "/api/jobs/build-job3/cancel")).toHaveLength(1);
  });

  it("asks before a published layer goes back to live", async () => {
    const { calls } = renderTab(PUBLISHED, {
      [`GET ${BUILDS}`]: { body: PUBLISHED_BUILDS },
      [`PATCH ${PATH}`]: ({ body }) => ({
        body: { layer: { ...PUBLISHED, ...(body as Partial<Layer>), currentBuildId: null } },
      }),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    await userEvent.click(mode.getByRole("radio", { name: /Live/ }));
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "The layer stops serving the published file. The file is deleted after the grace period.",
    );
    expect(patches(calls)).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Switch to Live" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ mode: "live" }]);
    expect(mode.getByRole("radio", { name: /Live/ })).toBeChecked();
    // The history is reloaded to show the build replaced.
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.path === BUILDS).length).toBeGreaterThan(1),
    );
  });

  it("sends the maximum age when a published layer goes to cached", async () => {
    const { calls } = renderTab(PUBLISHED, {
      [`GET ${BUILDS}`]: { body: PUBLISHED_BUILDS },
      [`PATCH ${PATH}`]: ({ body }) => ({
        body: { layer: { ...PUBLISHED, ...(body as Partial<Layer>), currentBuildId: null } },
      }),
    });
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    await userEvent.click(mode.getByRole("radio", { name: /Cached/ }));
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Switch to Cached",
      }),
    );
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ mode: "cached", cacheMaxAgeSeconds: 3600 }]);
  });
});

describe("Rebuild on a published layer", () => {
  it("publishes again with the current build's maximum zoom", async () => {
    const { calls } = stubFetch({
      [`GET ${PATH}`]: { body: { layer: PUBLISHED } },
      [`GET ${PATH}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
      [`GET ${BUILDS}`]: { body: PUBLISHED_BUILDS },
      [`POST ${PUBLISH}`]: { status: 202, body: { job: buildJob() } },
      // The build reads the recorded columns, so Rebuild captures them first (D-132).
      [`POST ${PATH}/refresh`]: {
        body: {
          layer: { ...PUBLISHED, revision: PUBLISHED.revision + 1 },
          columns: {
            added: ["girth"],
            removed: [],
            retyped: [],
            geometryTypeChanged: false,
            sridChanged: false,
            removedPermissions: [],
            reset: [],
            styleWarnings: [],
          },
        },
      },
    });
    renderAt(`/layers/${ID}`, <LayerDetailPage id={ID} />);
    await screen.findByRole("heading", { name: "Country borders" });
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    const rebuild = screen.getByRole("button", { name: "Rebuild" });
    expect(rebuild).toHaveAccessibleDescription(
      "Edits made outside Karta, and columns added to the table, show after a rebuild.",
    );
    await userEvent.click(rebuild);
    expect(await screen.findByText(/Rebuild started/)).toBeInTheDocument();
    expect(screen.getByText(/New column: “girth”/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      "/jobs/build-job3",
    );
    expect(calls.filter((c) => c.path === PUBLISH).map((c) => c.body)).toEqual([{ maxZoom: 12 }]);
    const order = calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(order).toEqual([`${PATH}/refresh`, PUBLISH]);
  });
});
