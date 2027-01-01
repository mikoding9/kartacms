import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerSchedule } from "../api/types.ts";
import type { LayerRecipe } from "../recipes/api.ts";
import { layerRecipe, MADE, madeSchedule } from "../recipes/fixtures.ts";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { JobDetailPage } from "./JobDetailPage.tsx";

beforeEach(() => vi.stubGlobal("EventSource", undefined));
afterEach(() => vi.unstubAllGlobals());

const PATH = `/api/layers/${MADE.id}`;
const job = {
  id: "job1",
  type: "recipe_run",
  status: "running",
  progress: null,
  layerId: MADE.id,
  layerIds: [],
  uploadId: null,
  result: null,
  error: null,
  attempts: 1,
  createdAt: "2026-12-29T10:00:00Z",
  startedAt: "2026-12-29T10:00:01Z",
  finishedAt: null,
  createdBy: null,
};

async function askToCancel(recipe: Partial<LayerRecipe>, schedule: Partial<LayerSchedule> = {}) {
  const { calls } = stubFetch({
    "GET /api/jobs/job1": { body: { job, layers: [] } },
    [`GET ${PATH}`]: { body: { layer: MADE } },
    [`GET ${PATH}/recipe`]: { body: layerRecipe(recipe) },
    [`GET ${PATH}/schedule`]: { body: { schedule: madeSchedule(schedule) } },
  });
  renderAt("/jobs/job1", <JobDetailPage id="job1" />);
  await userEvent.click(await screen.findByRole("button", { name: "Cancel job" }));
  const dialog = await screen.findByRole("alertdialog");
  await waitFor(() => {
    for (const path of [`${PATH}/recipe`, `${PATH}/schedule`])
      expect(calls.some((call) => call.path === path)).toBe(true);
  });
  return dialog;
}

describe("cancelling a run of a made layer (D-253)", () => {
  it("says that a layer behind its sources is made again all the same", async () => {
    const dialog = await askToCancel({ current: false });
    await waitFor(() => expect(dialog).toHaveTextContent("made again after about 10 minutes"));
    expect(dialog).toHaveTextContent("To stop it for good, choose Pause on the layer's page.");
  });

  it.each([
    ["doesn't follow them", { current: false, follow: false }, {}],
    ["is up to date", { current: true }, {}],
    ["has stopped", { current: false, stopped: "row_rule" as const }, {}],
    ["is paused", { current: false }, { enabled: false }],
  ])("doesn't say so when it %s", async (_, recipe, schedule) => {
    const dialog = await askToCancel(recipe, schedule);
    await waitFor(() => expect(dialog).not.toHaveTextContent("made again after"));
    expect(dialog).toHaveTextContent("The layer keeps the data it had.");
  });
});
