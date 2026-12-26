import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientGoneError, FairQueue, type FairQueueOptions, TooBusyError } from "./fair-queue.js";

describe("the queue in front of the public queries (D-223)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Asks in the name of an address; `started` has the names in order, `leave` ends one. */
  function make(options: Partial<FairQueueOptions>) {
    const queue = new FairQueue({ slots: 2, maxWaitMs: 1000, ...options });
    const started: string[] = [];
    const leave: Record<string, () => void> = {};
    const refused: Record<string, unknown> = {};
    const ask = async (name: string, signal?: AbortSignal) => {
      void queue.enter(name.slice(0, 1), signal).then(
        (done) => {
          started.push(name);
          leave[name] = done;
        },
        (e: unknown) => {
          refused[name] = e;
        },
      );
      await vi.advanceTimersByTimeAsync(0);
    };
    const end = async (name: string) => {
      leave[name]?.();
      await vi.advanceTimersByTimeAsync(0);
    };
    return { queue, started, refused, ask, end };
  }

  it("leaves one slot that a single address can't take", async () => {
    const { started, ask } = make({ slots: 3 });
    for (const name of ["a1", "a2", "a3", "b1"]) await ask(name);
    expect(started).toEqual(["a1", "a2", "b1"]);
  });

  it("gives an address the only slot there is", async () => {
    const { started, ask, end } = make({ slots: 1 });
    await ask("a1");
    await ask("a2");
    expect(started).toEqual(["a1"]);
    await end("a1");
    expect(started).toEqual(["a1", "a2"]);
  });

  it("takes turns between addresses, each in its own order", async () => {
    const { started, ask, end } = make({ slots: 1 });
    for (const name of ["a1", "a2", "a3", "b1", "b2", "c1"]) await ask(name);
    for (let i = 0; i < 6; i++) await end(started.at(-1) ?? "");
    expect(started).toEqual(["a1", "b1", "c1", "a2", "b2", "a3"]);
  });

  it("refuses what is past an address's share of the queue, and past the queue", async () => {
    const { queue, refused, ask } = make({ slots: 1, waiting: 3, waitingEach: 2 });
    for (const name of ["a1", "a2", "a3", "a4", "b1", "c1"]) await ask(name);
    expect(Object.keys(refused)).toEqual(["a4", "c1"]);
    expect(refused.a4).toBeInstanceOf(TooBusyError);
    expect(queue.waiting).toBe(3);
  });

  it("refuses whoever waited too long, and forgets them", async () => {
    const { queue, started, refused, ask, end } = make({ slots: 1 });
    await ask("a1");
    await ask("b1");
    await vi.advanceTimersByTimeAsync(1001);
    expect(refused.b1).toBeInstanceOf(TooBusyError);
    expect(queue.waiting).toBe(0);
    await end("a1");
    await ask("c1");
    expect(started).toEqual(["a1", "c1"]);
  });

  it("drops the waiting work of a client that has gone", async () => {
    const { queue, started, refused, ask, end } = make({ slots: 1 });
    const client = new AbortController();
    await ask("a1");
    await ask("b1", client.signal);
    await ask("c1");
    client.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(refused.b1).toBeInstanceOf(ClientGoneError);
    await ask("b2", client.signal);
    expect(refused.b2).toBeInstanceOf(ClientGoneError);
    expect(queue.waiting).toBe(1);
    await end("a1");
    expect(started).toEqual(["a1", "c1"]);
  });

  it("counts a slot that is given back twice once", async () => {
    const { started, ask, end } = make({ slots: 1 });
    await ask("a1");
    await end("a1");
    await end("a1");
    await ask("b1");
    await ask("c1");
    expect(started).toEqual(["a1", "b1"]);
  });
});
