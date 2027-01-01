/** How many requests a tab sends while nothing happens, and while a job is watched (D-276). */
import { act, cleanup, render } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { JobDetailPage } from "../activity/JobDetailPage.tsx";
import { JobsPage } from "../activity/JobsPage.tsx";
import { fetcher } from "../api/client.ts";
import { RequireSession } from "../auth/RequireSession.tsx";
import { ADMIN, stubFetch } from "../test/utils.tsx";
import { resetJobEventsForTests } from "./events.ts";
import { FakeEventSource, jobEvent, stubEventSource } from "./fakeEventSource.ts";
import { NotificationBell, resetNotificationsForTests } from "./NotificationBell.tsx";

const JOB = {
  id: "j1",
  type: "vector_ingest",
  status: "running",
  progress: 0,
  layerId: null,
  layerIds: [],
  uploadId: null,
  result: null,
  error: null,
  attempts: 1,
  createdAt: "2026-12-21T10:00:00Z",
  startedAt: "2026-12-21T10:00:01Z",
  finishedAt: null,
  createdBy: { id: ADMIN.id, name: ADMIN.name },
};

beforeEach(() => {
  localStorage.clear();
  stubEventSource();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  resetJobEventsForTests();
  resetNotificationsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** The panel's shell as far as it asks for anything, with SWR set as in App. */
async function openTab(path: string, page?: React.ReactNode) {
  const { calls } = stubFetch({
    "GET /api/me": { body: { user: ADMIN } },
    "GET /api/jobs": { body: { jobs: [JOB], total: 1 } },
    "GET /api/jobs/j1": { body: { job: JOB, layers: [] } },
    "GET /api/schedules/failures": { body: { failures: [] } },
    "GET /api/webhooks": { body: { webhooks: [] } },
    "GET /api/background": {
      body: { lastRoundAt: null, stalled: false, workerSeenAt: null, workerStalled: false },
    },
  });
  const location = memoryLocation({ path });
  render(
    <SWRConfig value={{ provider: () => new Map(), fetcher, revalidateOnFocus: false }}>
      <Router hook={location.hook} searchHook={location.searchHook}>
        <RequireSession>
          <NotificationBell collapsed={false} />
          <NotificationBell collapsed />
          {page}
        </RequireSession>
      </Router>
    </SWRConfig>,
  );
  await pass(100);
  act(() => FakeEventSource.latest().open());
  await pass(5_000);
  calls.length = 0;
  return calls;
}

// Before D-276: 240.
it("asks little in an hour in which nothing happens", async () => {
  const calls = await openTab("/maps");
  for (let quarter = 0; quarter < 4; quarter++) {
    for (let s = 0; s < 895; s += 5) {
      await pass(5_000);
      if (s % 25 === 0) act(() => FakeEventSource.latest().emit("ping", {}));
    }
    act(() => FakeEventSource.latest().drop());
    await pass(5_000);
    act(() => FakeEventSource.latest().open());
  }
  expect(calls.length).toBeLessThanOrEqual(60);
});

it.each([
  ["the jobs list", "/jobs", <JobsPage key="list" />],
  ["the job's page", "/jobs/j1", <JobDetailPage key="job" id="j1" />],
])("asks for nothing at each step of a job: %s", async (_name, path, page) => {
  const calls = await openTab(path, page);
  // Two minutes, with a step every 2 s, as the worker reports them at most.
  for (let step = 1; step <= 60; step++) {
    await pass(2_000);
    act(() => {
      FakeEventSource.latest().emit("job", jobEvent({ progress: step / 61 }));
      if (step % 12 === 0) FakeEventSource.latest().emit("ping", {});
    });
  }
  expect(calls.length).toBeLessThanOrEqual(3);
});
