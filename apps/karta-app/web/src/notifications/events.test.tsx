import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePolledSWR } from "../activity/shared.tsx";
import { renderAt, stubFetch } from "../test/utils.tsx";
import {
  EVENTS_URL,
  HIDDEN_MS,
  type JobEvent,
  resetJobEventsForTests,
  retryDelay,
  useEventStreamConnected,
  useJobEvents,
} from "./events.ts";
import { FakeEventSource, jobEvent, stubEventSource } from "./fakeEventSource.ts";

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

  it("reports the connection", () => {
    renderHook(() => useJobEvents(() => {}));
    const { result } = renderHook(() => useEventStreamConnected());
    expect(result.current).toBe(false);
    act(() => FakeEventSource.latest().open());
    expect(result.current).toBe(true);
    act(() => FakeEventSource.latest().fail());
    expect(result.current).toBe(false);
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
      source.emit("job", jobEvent({ progress: 0.1 }));
      source.emit("job", jobEvent({ progress: 0.2 }));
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
