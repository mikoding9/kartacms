import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job, Layer, LayerCacheStats } from "../api/types.ts";
import { makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { LayerDetailPage } from "./LayerDetailPage.tsx";
import { ageChoiceFor, ageSeconds, formatDuration } from "./PublishingTab.tsx";

const user = vi.hoisted(() => ({ isAdmin: true }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    roleId: "r1",
    roleName: "admin",
    isAdmin: user.isAdmin,
  }),
}));
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({ slug }: { slug: string }) => <div data-testid="layer-map">map {slug}</div>,
}));

const ID = makeLayer().id;
const PATH = `/api/layers/${ID}`;
const CACHE = `${PATH}/cache`;

beforeEach(() => {
  user.isAdmin = true;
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
    uploadId: null,
    result: { deleted: 1234, layers: 1 },
    error: null,
    attempts: 1,
    createdAt: "2026-12-21T10:00:00Z",
    startedAt: "2026-12-21T10:00:01Z",
    finishedAt: "2026-12-21T10:00:02Z",
    createdBy: "u1",
    ...overrides,
  };
}

function renderTab(layer: Layer, routes: StubRoutes = {}) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { layer } },
    [`GET ${CACHE}`]: { body: stats() },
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
    expect(links.map((link) => link.textContent)).toEqual(["Overview", "Styles", "Publishing"]);
    expect(within(nav).getByRole("link", { name: "Publishing" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows a live layer with Published disabled and no cache section", async () => {
    const { calls } = renderTab(makeLayer());
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    expect(mode.getByRole("radio", { name: /Live/ })).toBeChecked();
    expect(mode.getByRole("radio", { name: /Cached/ })).toBeEnabled();
    const published = mode.getByRole("radio", { name: /Published/ });
    expect(published).toBeDisabled();
    expect(published).toHaveAccessibleDescription("Coming in a later version.");
    expect(mode.getByText(/Edits show at once/)).toBeInTheDocument();
    expect(mode.queryByLabelText("Maximum age")).not.toBeInTheDocument();
    expect(mode.getByRole("button", { name: "Save" })).toBeDisabled();
    await vi.waitFor(() => expect(calls.some((c) => c.path === CACHE)).toBe(true));
    expect(screen.queryByRole("region", { name: "Cache" })).not.toBeInTheDocument();
  });

  it("does not offer Cached for raster or remote layers", async () => {
    renderTab(makeLayer({ sourceType: "remote", sourceSchema: null, sourceTable: null }));
    await screen.findByRole("heading", { name: "Country borders" });
    const cached = modeSection().getByRole("radio", { name: /Cached/ });
    expect(cached).toBeDisabled();
    expect(cached).toHaveAccessibleDescription(
      "Remote layers get their own modes in a later version.",
    );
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
    expect(age).toHaveValue("3600");
    expect(age).toHaveAccessibleDescription("Edits made outside kartaCMS show within this time.");
    expect(mode.getByText(/redrawn after the maximum age/)).toBeInTheDocument();
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await mode.findByText("Saved")).toBeInTheDocument();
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
    await userEvent.selectOptions(mode.getByLabelText("Maximum age"), "custom");
    const amount = mode.getByLabelText("Custom maximum age");
    await userEvent.clear(amount);
    await userEvent.type(amount, "31");
    await userEvent.selectOptions(mode.getByLabelText("Unit"), "days");
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(mode.getByText("Enter a maximum age from 1 minute to 30 days.")).toBeInTheDocument();
    expect(patches(calls)).toEqual([]);

    await userEvent.clear(amount);
    await userEvent.type(amount, "90");
    await userEvent.selectOptions(mode.getByLabelText("Unit"), "minutes");
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await mode.findByText("Saved")).toBeInTheDocument();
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
    await userEvent.selectOptions(mode.getByLabelText("Maximum age"), "604800");
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await mode.findByText("Saved")).toBeInTheDocument();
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
    expect(mode.getByLabelText("Maximum age")).toHaveValue("300");
    await userEvent.click(mode.getByRole("radio", { name: /Live/ }));
    expect(mode.getByText(/its cached tiles are removed/)).toBeInTheDocument();
    await userEvent.click(mode.getByRole("button", { name: "Save" }));
    expect(await mode.findByText("Saved")).toBeInTheDocument();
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
    expect(await mode.findByRole("alert")).toHaveTextContent(
      "This layer cannot be cached. Only vector layers from a table or an uploaded file can.",
    );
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
    await userEvent.selectOptions(mode.getByLabelText("Maximum age"), "300");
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
      "/activity/jobs/purge1",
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
    const dialog = await screen.findByRole("dialog");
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

  it("is read-only for non-admins and does not ask for cache statistics", async () => {
    user.isAdmin = false;
    const { calls } = renderTab(makeLayer({ mode: "cached", cacheMaxAgeSeconds: 86400 }));
    await screen.findByRole("heading", { name: "Country borders" });
    const mode = modeSection();
    expect(mode.getByRole("radio", { name: /Cached/ })).toBeChecked();
    expect(mode.getByRole("radio", { name: /Live/ })).toBeDisabled();
    expect(mode.getByLabelText("Maximum age")).toBeDisabled();
    expect(mode.getByLabelText("Maximum age")).toHaveValue("86400");
    expect(mode.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Cache" })).not.toBeInTheDocument();
    expect(calls.some((c) => c.path === CACHE)).toBe(false);
  });
});

describe("Refresh on a cached layer", () => {
  it("says cached tiles are drawn again", async () => {
    const cached = makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 });
    stubFetch({
      [`GET ${PATH}`]: { body: { layer: cached } },
      [`GET ${PATH}/maps`]: { body: { maps: [] } },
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
