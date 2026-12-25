import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client.ts";
import type { MapDraft } from "../draft.ts";
import { docFromDraft, draftFromDoc, KEEP_MS, useServerDraft } from "./useServerDraft.ts";

const api = vi.hoisted(() => vi.fn());
vi.mock("../../api/client.ts", async (original) => ({ ...(await original<object>()), api }));

const SAVED: MapDraft = {
  title: "City",
  slug: "city",
  description: "",
  keywords: [],
  basemapId: null,
  noBasemap: false,
  view: null,
  items: [
    {
      kind: "group",
      group: { id: "g", title: "Group", folded: false },
      layers: [
        {
          layerId: "a",
          styleId: null,
          visible: true,
          opacity: 1,
          groupId: "g",
          filter: null,
          interaction: null,
          style: null,
          below: null,
        },
      ],
    },
  ],
  design: null,
};
const titled = (title: string): MapDraft => ({ ...SAVED, title });

/** The bodies of the writes so far. */
const puts = () =>
  api.mock.calls.filter(([, r]) => r?.method === "PUT").map(([, request]) => request.body);
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** What GET answers, and a server that counts versions. */
function serve(draft: unknown = null) {
  let version = (draft as { version?: number } | null)?.version ?? 0;
  api.mockImplementation(async (_url: string, request?: { method?: string }) => {
    if (request?.method !== "PUT") return { draft };
    version += 1;
    return { id: "d1", version };
  });
}

function setup(draft = SAVED) {
  return renderHook(
    (props: { draft: MapDraft; saved: MapDraft }) =>
      useServerDraft({ mapId: "m1", enabled: true, revision: 3, ...props }),
    { initialProps: { draft, saved: SAVED } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  serve();
});
afterEach(() => {
  vi.useRealTimers();
  api.mockReset();
});

describe("useServerDraft (D-207)", () => {
  it("goes there and back unchanged", () => {
    expect(draftFromDoc(docFromDraft(SAVED))).toEqual(SAVED);
  });

  it("writes nothing until something changes, then the latest after a moment", async () => {
    const { result, rerender } = setup();
    await wait(KEEP_MS * 2);
    expect(puts()).toEqual([]);
    expect(result.current.state).toBe("kept");
    rerender({ draft: titled("A"), saved: SAVED });
    expect(result.current.state).toBe("pending");
    await wait(KEEP_MS / 2);
    rerender({ draft: titled("AB"), saved: SAVED });
    await wait(KEEP_MS / 2);
    expect(puts()).toEqual([{ version: null, baseRevision: 3, doc: docFromDraft(titled("AB")) }]);
    expect(result.current).toMatchObject({ state: "kept", id: "d1" });
    // Saved, or undone: nothing is unsaved any more.
    rerender({ draft: SAVED, saved: SAVED });
    await wait(KEEP_MS);
    expect(puts()[1]).toEqual({ version: 1, baseRevision: 3, doc: null });
  });

  it("goes on writing after a change that was taken back at once", async () => {
    const { result, rerender } = setup();
    await wait(0);
    rerender({ draft: titled("A"), saved: SAVED });
    rerender({ draft: SAVED, saved: SAVED });
    await wait(KEEP_MS);
    expect(puts()).toEqual([]);
    expect(result.current.state).toBe("kept");
    rerender({ draft: titled("B"), saved: SAVED });
    await wait(KEEP_MS);
    expect(puts()).toMatchObject([{ doc: { title: "B" } }]);
  });

  it("sends one at a time, and what came meanwhile right after", async () => {
    const answers: (() => void)[] = [];
    let version = 0;
    api.mockImplementation((_url: string, request?: { method?: string }) =>
      request?.method === "PUT"
        ? new Promise((resolve) => {
            version += 1;
            const answer = { id: "d1", version };
            answers.push(() => resolve(answer));
          })
        : Promise.resolve({ draft: null }),
    );
    const { rerender } = setup();
    await wait(0);
    rerender({ draft: titled("A"), saved: SAVED });
    await wait(KEEP_MS);
    rerender({ draft: titled("B"), saved: SAVED });
    await wait(KEEP_MS * 3);
    expect(puts()).toHaveLength(1);
    answers[0]?.();
    await wait(0);
    expect(puts()[1]).toMatchObject({ version: 1, doc: { title: "B" } });
  });

  it("offers what was left, and writes nothing over it before the answer", async () => {
    const doc = docFromDraft(titled("Left"));
    serve({ id: "d1", version: 4, baseRevision: 2, doc, updatedAt: "2026-12-25T10:00:00Z" });
    const { result, rerender } = setup();
    await wait(0);
    expect(result.current.offer).toMatchObject({ draft: titled("Left"), outdated: true });
    rerender({ draft: titled("New"), saved: SAVED });
    await wait(KEEP_MS * 3);
    expect(puts()).toEqual([]);
    act(() => result.current.settle());
    await wait(KEEP_MS);
    expect(result.current.offer).toBeNull();
    expect(puts()).toEqual([{ version: 4, baseRevision: 3, doc: docFromDraft(titled("New")) }]);
  });

  it("stops when another tab changed the draft, until this one takes over", async () => {
    const { result, rerender } = setup();
    await wait(0);
    api.mockRejectedValueOnce(new ApiError(409, "draft_changed", "elsewhere"));
    rerender({ draft: titled("A"), saved: SAVED });
    await wait(KEEP_MS);
    expect(result.current.state).toBe("elsewhere");
    rerender({ draft: titled("AB"), saved: SAVED });
    await wait(60_000);
    expect(puts()).toHaveLength(1);
    serve({ id: "d1", version: 7, baseRevision: 3, doc: null, updatedAt: "" });
    act(() => result.current.takeOver());
    await wait(0);
    expect(puts()[1]).toMatchObject({ version: 7, doc: { title: "AB" } });
    expect(result.current.state).toBe("kept");
  });

  it("tries again after a failure", async () => {
    const { result, rerender } = setup();
    await wait(0);
    api.mockRejectedValueOnce(new ApiError(0, "network", "offline"));
    rerender({ draft: titled("A"), saved: SAVED });
    await wait(KEEP_MS);
    expect(result.current.state).toBe("failed");
    await wait(5000);
    expect(result.current.state).toBe("kept");
    expect(puts()).toHaveLength(2);
  });

  it("makes a draft for the preview when there is none, with nothing unsaved", async () => {
    const { result } = setup();
    await wait(0);
    let id = "";
    await act(async () => {
      id = await result.current.open();
    });
    expect(id).toBe("d1");
    expect(puts()).toEqual([{ version: null, baseRevision: 3, doc: null }]);
  });

  it("sends the last change as the editor closes", async () => {
    const { rerender, unmount } = setup();
    await wait(0);
    rerender({ draft: titled("Last"), saved: SAVED });
    unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(puts()).toMatchObject([{ doc: { title: "Last" } }]);
  });
});
