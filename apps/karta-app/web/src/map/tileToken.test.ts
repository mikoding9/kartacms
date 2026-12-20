import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client.ts";
import { resetTokenCounter, stubFetch, tokenRoute } from "../test/utils.tsx";
import {
  clearTileToken,
  currentTileToken,
  getTileToken,
  RETRY_MS,
  resetTileTokenForTests,
  retainTileToken,
  useTileTokenStore,
} from "./tileToken.ts";

const tokenCalls = (fetchMock: ReturnType<typeof stubFetch>["fetchMock"]) =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/tile-tokens")).length;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  resetTileTokenForTests();
  resetTokenCounter();
});

afterEach(() => {
  resetTileTokenForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("getTileToken", () => {
  it("exchanges a token with POST /api/tile-tokens and reuses it", async () => {
    const { fetchMock } = stubFetch({ "POST /api/tile-tokens": tokenRoute() });
    await expect(getTileToken()).resolves.toBe("token-1");
    await expect(getTileToken()).resolves.toBe("token-1");
    expect(tokenCalls(fetchMock)).toBe(1);
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(currentTileToken()).toBe("token-1");
  });

  it("shares one exchange between concurrent callers", async () => {
    const { fetchMock } = stubFetch({ "POST /api/tile-tokens": tokenRoute() });
    const tokens = await Promise.all([getTileToken(), getTileToken(), getTileToken()]);
    expect(tokens).toEqual(["token-1", "token-1", "token-1"]);
    expect(tokenCalls(fetchMock)).toBe(1);
  });

  it("exchanges again when the token expires within 60 s", async () => {
    const { fetchMock } = stubFetch({ "POST /api/tile-tokens": tokenRoute(300) });
    await getTileToken();
    vi.setSystemTime(Date.now() + 239_000);
    await expect(getTileToken()).resolves.toBe("token-1");
    vi.setSystemTime(Date.now() + 2_000);
    await expect(getTileToken()).resolves.toBe("token-2");
    expect(tokenCalls(fetchMock)).toBe(2);
  });

  it("re-exchanges after clearTileToken", async () => {
    const { fetchMock } = stubFetch({ "POST /api/tile-tokens": tokenRoute() });
    await getTileToken();
    clearTileToken();
    expect(currentTileToken()).toBeUndefined();
    await expect(getTileToken()).resolves.toBe("token-2");
    expect(tokenCalls(fetchMock)).toBe(2);
  });

  it("does not store a token from an exchange that was cleared mid-flight", async () => {
    stubFetch({ "POST /api/tile-tokens": tokenRoute() });
    const stale = getTileToken();
    clearTileToken();
    await stale;
    expect(currentTileToken()).toBeUndefined();
  });

  it("rejects with ApiError when the exchange fails, and records the error", async () => {
    stubFetch({
      "POST /api/tile-tokens": () => ({
        status: 500,
        body: { error: "internal", message: "Boom" },
      }),
    });
    const error = await getTileToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(500);
    expect(useTileTokenStore.getState().error?.message).toBe("Boom");
  });
});

describe("retainTileToken", () => {
  it("exchanges at once and refreshes 60 s before expiry while retained", async () => {
    const { fetchMock } = stubFetch({ "POST /api/tile-tokens": tokenRoute(300) });
    const release = retainTileToken();
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenCalls(fetchMock)).toBe(1);
    await vi.advanceTimersByTimeAsync(239_000);
    expect(tokenCalls(fetchMock)).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tokenCalls(fetchMock)).toBe(2);
    expect(currentTileToken()).toBe("token-2");

    release();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(tokenCalls(fetchMock)).toBe(2);
  });

  it("retries a failed refresh later, but not after a 401", async () => {
    let fail: number | null = 503;
    const ok = tokenRoute();
    const { fetchMock } = stubFetch({
      "POST /api/tile-tokens": (request) =>
        fail ? { status: fail, body: { error: "unavailable" } } : ok(request),
    });
    const release = retainTileToken();
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenCalls(fetchMock)).toBe(1);
    fail = null;
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(tokenCalls(fetchMock)).toBe(2);
    expect(currentTileToken()).toBe("token-1");
    release();

    resetTileTokenForTests();
    fail = 401;
    const release2 = retainTileToken();
    await vi.advanceTimersByTimeAsync(0);
    const calls = tokenCalls(fetchMock);
    await vi.advanceTimersByTimeAsync(RETRY_MS * 4);
    expect(tokenCalls(fetchMock)).toBe(calls);
    release2();
  });
});
