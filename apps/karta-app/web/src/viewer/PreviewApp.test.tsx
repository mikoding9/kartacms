import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreviewApp } from "./PreviewApp.tsx";

const viewer = vi.hoisted(() => ({ props: [] as Record<string, unknown>[], easeTo: vi.fn() }));
vi.mock("./ViewerApp.tsx", async () => {
  const { useEffect } = await import("react");
  return {
    ViewerMap: (props: { meta: { title: string }; onMap: (map: unknown) => void }) => {
      viewer.props.push(props);
      const { onMap } = props;
      useEffect(() => onMap({ easeTo: viewer.easeTo }), [onMap]);
      return <h1>{props.meta.title}</h1>;
    },
  };
});

class FakeEventSource {
  static all: FakeEventSource[] = [];
  static CLOSED = 2;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, (event: { data: string }) => void>();
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, listener);
  }
  send(type: string, data: unknown = {}) {
    act(() => this.listeners.get(type)?.({ data: JSON.stringify(data) }));
  }
}

const style = (name: string, note: Record<string, unknown> = {}) => ({
  version: 8,
  name,
  sources: {},
  layers: [],
  metadata: { "karta:draft": { version: 1, unsaved: true, closed: [], hidden: 0, ...note } },
});

let answer: { status: number; body?: unknown };
let tokenStatus = 200;
const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
  String(input).endsWith("/tile-tokens")
    ? Response.json({ token: "t", expiresIn: 300 }, { status: tokenStatus })
    : Response.json(answer.body ?? {}, { status: answer.status }),
) as unknown as typeof fetch;

beforeEach(() => {
  vi.stubGlobal("EventSource", FakeEventSource);
  tokenStatus = 200;
  answer = { status: 200, body: style("First") };
});
afterEach(() => {
  vi.unstubAllGlobals();
  FakeEventSource.all = [];
  viewer.props = [];
  viewer.easeTo.mockReset();
  document.title = "";
});

const stream = () => FakeEventSource.all.at(-1) as FakeEventSource;

/** Shown, and settled: its title is set last, once its map is known. */
const opened = async () => {
  await screen.findByRole("heading", { name: "First" });
  await waitFor(() => expect(document.title).toBe("Preview: First"));
};

describe("PreviewApp (D-207)", () => {
  it("draws the draft with the visitor's page, and follows it", async () => {
    render(<PreviewApp id="d1" fetch={fetchImpl} />);
    await opened();
    expect(stream().url).toBe("/api/map-drafts/d1/events");
    expect(viewer.props.at(-1)).toMatchObject({ embed: false });
    expect(screen.getByRole("complementary", { name: "Preview" })).toHaveTextContent(
      "Not saved yet",
    );
    expect(document.title).toBe("Preview: First");
    answer = {
      status: 200,
      body: style("Second", { unsaved: false, closed: ["Secret parks"], hidden: 1 }),
    };
    stream().send("draft", { version: 2 });
    await screen.findByRole("heading", { name: "Second" });
    const note = screen.getByRole("complementary", { name: "Preview" });
    expect(note).toHaveTextContent("As saved");
    expect(note).toHaveTextContent("Visitors don't see Secret parks.");
    expect(note).toHaveTextContent("One layer is left out");
  });

  it("says which version it shows, and what is left out of it (D-217)", async () => {
    const createdAt = "2026-12-03T10:00:00Z";
    const kept = { name: "Launch", createdAt };
    answer = { status: 200, body: style("First", { unsaved: true, hidden: 2, kept }) };
    render(<PreviewApp id="v1" fetch={fetchImpl} />);
    await opened();
    const note = screen.getByRole("complementary", { name: "Preview" });
    const date = new Date(createdAt).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    expect(note).toHaveTextContent(`Version of ${date}`);
    expect(note).toHaveTextContent("“Launch”");
    expect(note).not.toHaveTextContent("Not saved yet");
    expect(note).toHaveTextContent("2 layers are left out: deleted, or you can't read them.");
  });

  it("says when a version can't be read, and doesn't ask again (D-217)", async () => {
    answer = { status: 422, body: { error: "version_unreadable", message: "x" } };
    render(<PreviewApp id="v1" fetch={fetchImpl} />);
    await screen.findByRole("heading", { name: "This version can't be shown" });
    expect(screen.getByRole("status")).toHaveTextContent("can't read the design of its page");
    expect(stream().close).toHaveBeenCalled();
  });

  it("goes where the editor looks", async () => {
    render(<PreviewApp id="d1" fetch={fetchImpl} />);
    await opened();
    stream().send("camera", { center: [1, 2], zoom: 3, bearing: 0, pitch: 0 });
    expect(viewer.easeTo).toHaveBeenCalledWith(
      expect.objectContaining({ center: [1, 2], zoom: 3 }),
    );
  });

  it("asks to sign in, and says when the draft is gone", async () => {
    tokenStatus = 401;
    const { unmount } = render(<PreviewApp id="d1" fetch={fetchImpl} />);
    await screen.findByRole("heading", { name: "Sign in to see this preview" });
    expect(FakeEventSource.all).toEqual([]);
    unmount();

    tokenStatus = 200;
    render(<PreviewApp id="d1" fetch={fetchImpl} />);
    await opened();
    answer = { status: 404 };
    stream().send("gone");
    await screen.findByRole("heading", { name: "This preview is not available" });
    expect(stream().close).toHaveBeenCalled();
  });

  it("keeps what it shows while the connection is down", async () => {
    render(<PreviewApp id="d1" fetch={fetchImpl} />);
    await opened();
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    act(() => stream().onerror?.());
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting…");
    expect(screen.getByRole("heading", { name: "First" })).toBeInTheDocument();
    act(() => stream().onopen?.());
    expect(screen.getByRole("status")).toHaveTextContent("Not saved yet");
  });
});
