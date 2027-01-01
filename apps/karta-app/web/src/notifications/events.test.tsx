import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jobsRefreshInterval, progressInJobs, usePolledSWR } from "../activity/shared.tsx";
import type { Job, JobStatus } from "../api/types.ts";
import { renderAt, stubFetch } from "../test/utils.tsx";
import {
  EVENTS_URL,
  HIDDEN_MS,
  type JobEvent,
  resetJobEventsForTests,
  retryDelay,
  SILENT_MS,
  useJobEvents,
  useJobEventsLive,
} from "./events.ts";
import { FakeEventSource, jobEvent, stubEventSource } from "./fakeEventSource.ts";
import { EVENT_REFETCH_MS } from "./refetch.ts";

beforeEach(() => {
  stubEventSource();
});

afterEach(() => {
  resetJobEventsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useJobEvents (D-145)", () => {
  it("shares one stream between subscribers and closes it with the last", () => {
    const a = renderHook(() => useJobEvents(() => {}));
    const b = renderHook(() => useJobEvents(() => {}));
    expect(FakeEventSource.instances).toHaveLength(1);
    const source = FakeEventSource.latest();
    expect(source.url).toBe(EVENTS_URL);
    expect(source.withCredentials).toBe(true);
    a.unmount();
    expect(source.closed).toBe(false);
    b.unmount();
    expect(source.closed).toBe(true);
  });

  it("leaves no stream open in a page the browser keeps for Back", () => {
    renderHook(() => useJobEvents(() => {}));
    const source = FakeEventSource.latest();
    act(() => void window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    expect(source.closed).toBe(true);
    act(() => void window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.latest().closed).toBe(false);
  });

  it("lets go of the stream in a tab nobody looks at, and takes it up again", () => {
    vi.useFakeTimers();
    const look = (state: DocumentVisibilityState) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
    };
    renderHook(() => useJobEvents(() => {}));
    const source = FakeEventSource.latest();
    look("hidden");
    vi.advanceTimersByTime(HIDDEN_MS - 1);
    look("visible");
    vi.advanceTimersByTime(HIDDEN_MS);
    expect(source.closed).toBe(false);
    look("hidden");
    vi.advanceTimersByTime(HIDDEN_MS);
    expect(source.closed).toBe(true);
    look("visible");
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.restoreAllMocks();
  });

  it("opens nothing when disabled", () => {
    renderHook(() => useJobEvents(() => {}, false));
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("passes job events on and skips what is not one", () => {
    const seen: JobEvent[] = [];
    renderHook(() => useJobEvents((event) => seen.push(event)));
    const source = FakeEventSource.latest();
    act(() => {
      source.emit("job", jobEvent({ status: "succeeded" }));
      source.emit("job", "not json");
      source.emit("job", { hello: "world" });
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ id: "j1", status: "succeeded" });
  });

  it("is live only while the server hears of job changes itself (D-276)", () => {
    renderHook(() => useJobEvents(() => {}));
    const { result } = renderHook(() => useJobEventsLive());
    expect(result.current).toBe(0);
    const source = FakeEventSource.latest();
    act(() => source.open());
    const first = result.current;
    expect(first).toBeGreaterThan(0);
    act(() => source.emit("live", { live: false }));
    expect(result.current).toBe(0);
    act(() => source.emit("live", { live: true }));
    const second = result.current;
    expect(second).toBeGreaterThan(first);
    // Said again: something may have been missed.
    act(() => source.emit("live", { live: true }));
    expect(result.current).toBeGreaterThan(second);
    act(() => source.fail());
    expect(result.current).toBe(0);
  });

  it("opens a stream that fell silent again (D-276)", () => {
    vi.useFakeTimers();
    renderHook(() => useJobEvents(() => {}));
    const { result } = renderHook(() => useJobEventsLive());
    const source = FakeEventSource.latest();
    act(() => source.open());
    for (let n = 0; n < 10; n++) {
      act(() => void vi.advanceTimersByTime(25_000));
      source.emit("ping", {});
    }
    expect(FakeEventSource.instances).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(SILENT_MS));
    expect(source.closed).toBe(true);
    expect(result.current).toBe(0);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("tells progress from every other change (D-276)", () => {
    const told: boolean[] = [];
    renderHook(() => useJobEvents((_event, onlyProgress) => told.push(onlyProgress)));
    const send = (overrides: Partial<JobEvent>) =>
      act(() => FakeEventSource.latest().emit("job", jobEvent(overrides)));
    send({ status: "queued", progress: 0 });
    send({ progress: 0 });
    send({ progress: 0.2 });
    // It began again.
    send({ progress: 0 });
    send({ progress: 0.1 });
    send({ status: "succeeded", progress: 1 });
    // Late, after the end: not to be taken for progress.
    send({ progress: 0.3 });
    expect(told).toEqual([false, false, true, false, true, false, false]);
  });

  it("opens the stream again after the browser gives up, waiting longer each time", () => {
    vi.useFakeTimers();
    renderHook(() => useJobEvents(() => {}));
    act(() => FakeEventSource.latest().fail());
    expect(FakeEventSource.instances).toHaveLength(1);
    act(() => vi.advanceTimersByTime(retryDelay(0)));
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => FakeEventSource.latest().fail());
    act(() => vi.advanceTimersByTime(retryDelay(0)));
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => vi.advanceTimersByTime(retryDelay(1) - retryDelay(0)));
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("caps the wait at a minute", () => {
    expect(retryDelay(0)).toBe(1000);
    expect(retryDelay(3)).toBe(8000);
    expect(retryDelay(20)).toBe(60_000);
  });
});

function Polled() {
  const { data } = usePolledSWR<{ n: number }>("/api/thing", () => 0);
  return <p>n={data?.n ?? "…"}</p>;
}

describe("usePolledSWR with job events (D-145)", () => {
  it("refetches when a job event comes", async () => {
    let n = 0;
    const { calls } = stubFetch({
      "GET /api/thing": () => {
        n += 1;
        return { body: { n } };
      },
    });
    renderAt("/", <Polled />);
    expect(await screen.findByText("n=1")).toBeInTheDocument();
    const source = FakeEventSource.latest();
    act(() => {
      source.emit("job", jobEvent({ id: "a", status: "queued" }));
      source.emit("job", jobEvent({ id: "b", status: "queued" }));
    });
    expect(await screen.findByText("n=2")).toBeInTheDocument();
    // Two events close together make one refetch.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(calls.filter((call) => call.path === "/api/thing")).toHaveLength(2);
  });

  it("asks once for a new key while the stream is open", async () => {
    const { calls } = stubFetch({ "GET /api/thing": () => ({ body: { n: 1 } }) });
    renderHook(() => useJobEvents(() => {}));
    act(() => FakeEventSource.latest().open());
    renderAt("/", <Polled />);
    expect(await screen.findByText("n=1")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.filter((call) => call.path === "/api/thing")).toHaveLength(1);
  });

  it("refetches when the stream connects, since missed events are not replayed", async () => {
    let n = 0;
    stubFetch({
      "GET /api/thing": () => {
        n += 1;
        return { body: { n } };
      },
    });
    renderAt("/", <Polled />);
    expect(await screen.findByText("n=1")).toBeInTheDocument();
    act(() => FakeEventSource.latest().open());
    await waitFor(() => expect(screen.getByText("n=2")).toBeInTheDocument());
  });
});

type Answer = { jobs: { id: string; status: JobStatus; progress: number }[] };

/** A list of jobs as the pages have it, with a filter in its key. */
function Jobs({ status = "" }: { status?: string }) {
  const { data } = usePolledSWR<{ jobs: Job[] }>(
    `/api/jobs?status=${status}`,
    jobsRefreshInterval,
    { progressIn: progressInJobs },
  );
  return <p>{data ? data.jobs.map((j) => `${j.id} ${j.status} ${j.progress}`).join(", ") : "…"}</p>;
}

describe("progress from events (D-276)", () => {
  /** The list on a server whose jobs the test changes, with an open stream. */
  async function list(jobs: Answer["jobs"], status = "") {
    vi.useFakeTimers();
    const server = { jobs };
    const wanted = status.split(",").filter(Boolean);
    const { calls } = stubFetch({
      "GET /api/jobs": () => ({
        body: {
          jobs: server.jobs.filter((j) => wanted.length === 0 || wanted.includes(j.status)),
        },
      }),
    });
    const view = renderAt("/", <Jobs status={status} />);
    await pass(10);
    act(() => FakeEventSource.latest().open());
    await pass(1_000);
    calls.length = 0;
    const send = (overrides: Partial<JobEvent>) =>
      act(() => FakeEventSource.latest().emit("job", jobEvent(overrides)));
    return { server, calls, send, text: () => view.container.textContent };
  }
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const j = (id: string, status: JobStatus, progress: number) => ({ id, status, progress });

  it("shows a job's progress without asking, and asks when its status changes", async () => {
    const { server, calls, send, text } = await list([j("j1", "queued", 0)]);
    server.jobs = [j("j1", "running", 0)];
    send({ progress: 0 });
    await pass(1_000);
    expect(calls).toHaveLength(1);
    for (const progress of [0.1, 0.2, 0.3]) send({ progress });
    expect(text()).toBe("j1 running 0.3");
    await pass(20_000);
    expect(calls).toHaveLength(1);
    server.jobs = [j("j1", "succeeded", 1)];
    send({ status: "succeeded", progress: 1 });
    await pass(1_000);
    expect(text()).toBe("j1 succeeded 1");
    expect(calls).toHaveLength(2);
  });

  it("keeps a finished job finished when an older event comes after it", async () => {
    const { server, send, text } = await list([j("j1", "running", 0.5)]);
    send({ progress: 0.6 });
    server.jobs = [j("j1", "failed", 0.6)];
    send({ status: "failed", progress: 0.6 });
    send({ progress: 0.7 });
    send({ progress: 0.8 });
    await pass(2_000);
    expect(text()).toBe("j1 failed 0.6");
  });

  it("never goes back behind what the server answered", async () => {
    const { server, send, text } = await list([j("j1", "running", 0.5)]);
    send({ progress: 0.5 });
    server.jobs = [j("j1", "running", 0.9)];
    send({ id: "other", status: "queued" });
    await pass(1_000);
    send({ progress: 0.6 });
    expect(text()).toBe("j1 running 0.9");
  });

  it("loses no answer to progress that comes while it is on its way", async () => {
    const { server, send, text } = await list([j("j1", "running", 0.1)]);
    send({ progress: 0.1 });
    await pass(1_000);
    server.jobs = [j("j2", "queued", 0), j("j1", "running", 0.1)];
    send({ id: "j2", status: "queued", progress: 0 });
    // The request goes out at the end of this, and its answer comes after the event.
    act(() => void vi.advanceTimersByTime(EVENT_REFETCH_MS));
    send({ progress: 0.4 });
    await pass(10);
    expect(text()).toBe("j2 queued 0, j1 running 0.4");
  });

  it("asks once about a job that the page doesn't show, not at each step", async () => {
    const { calls, send, text } = await list([j("j1", "running", 0.1)]);
    for (let n = 0; n <= 20; n++) {
      send({ id: "elsewhere", progress: n / 20 });
      await pass(2_000);
    }
    expect(calls).toHaveLength(1);
    expect(text()).toBe("j1 running 0.1");
  });

  it("follows a filter by status: a job comes and goes with its own", async () => {
    const { server, send, text } = await list([j("j1", "queued", 0)], "running");
    expect(text()).toBe("");
    server.jobs = [j("j1", "running", 0)];
    send({ progress: 0 });
    await pass(1_000);
    send({ progress: 0.5 });
    expect(text()).toBe("j1 running 0.5");
    server.jobs = [j("j1", "succeeded", 1)];
    send({ status: "succeeded", progress: 1 });
    await pass(1_000);
    expect(text()).toBe("");
  });

  it("polls as before while the stream is away, and asks when it is back", async () => {
    const { server, calls, send, text } = await list([j("j1", "running", 0.1)]);
    send({ progress: 0.8 });
    await pass(1_000);
    calls.length = 0;
    act(() => FakeEventSource.latest().drop());
    // Cancelled and run again meanwhile: what was told before no longer counts.
    server.jobs = [j("j1", "running", 0.2)];
    await pass(4_500);
    expect(calls).toHaveLength(2);
    expect(text()).toBe("j1 running 0.2");
    server.jobs = [j("j1", "succeeded", 1)];
    act(() => FakeEventSource.latest().open());
    await pass(EVENT_REFETCH_MS + 10);
    expect(calls).toHaveLength(3);
    expect(text()).toBe("j1 succeeded 1");
  });
});
