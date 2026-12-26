import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenExpiry, watchHatchetToken } from "./hatchet-token.js";

const DAY = 24 * 60 * 60_000;
const NOW = new Date("2026-12-26T12:00:00.000Z");
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: unknown) => `${part({ alg: "ES256" })}.${part(claims)}.c2lnbmF0dXJl`;
const ending = (at: Date) => jwt({ sub: "t", exp: Math.floor(at.getTime() / 1000) });

describe("tokenExpiry (D-223)", () => {
  it("reads the end from the token, whoever signed it", () => {
    expect(tokenExpiry(ending(inDays(90)))).toEqual(inDays(90));
    expect(tokenExpiry(jwt({ exp: 1.5e9 + 0.5 }))).toEqual(new Date(1.5e12 + 500));
  });

  it.each([
    ["no end", jwt({ sub: "t" })],
    ["an end that is no number", jwt({ exp: "tomorrow" })],
    ["an end beyond all dates", jwt({ exp: 1e300 })],
    ["claims that are no object", jwt(null)],
    ["no JSON", `a.${Buffer.from("{").toString("base64url")}.c`],
    ["one part", "secret"],
    ["nothing", ""],
  ])("knows of none with %s", (_, token) => {
    expect(tokenExpiry(token)).toBeUndefined();
  });
});

describe("watchHatchetToken (D-223)", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => void vi.useRealTimers());

  function watch(token: string | undefined) {
    const log: string[] = [];
    return { log, watch: watchHatchetToken(token, (message) => log.push(message)) };
  }

  it("says nothing until 30 days before, then once a day, and that it has ended", async () => {
    const token = ending(inDays(31.5));
    const { log, watch: it } = watch(token);
    expect(it.current()).toBeNull();
    await vi.advanceTimersByTimeAsync(DAY);
    expect(it.current()).toBeNull();
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(it.current()).toEqual({
      status: "expires_soon",
      expiresAt: inDays(31.5).toISOString(),
    });
    await vi.advanceTimersByTimeAsync(DAY);
    expect(log).toHaveLength(2);
    expect(log[0]).toContain("2027-01-27");
    expect(log[0]).toContain("create-token.sh --force");
    await vi.advanceTimersByTimeAsync(29 * DAY);
    expect(it.current()?.status).toBe("expired");
    expect(log.at(-1)).toContain("ended on 2027-01-27");
    for (const secret of token.split(".")) expect(log.join()).not.toContain(secret);
    it.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says it at the start already", () => {
    expect(watch(ending(inDays(3))).log).toHaveLength(1);
    expect(watch(ending(inDays(-3))).watch.current()?.status).toBe("expired");
  });

  it("is silent without a token, and with one that has no end or can't be read", async () => {
    for (const token of [undefined, "nonsense", jwt({ sub: "t" })]) {
      const { log, watch: it } = watch(token);
      await vi.advanceTimersByTimeAsync(2 * DAY);
      expect(it.current()).toBeNull();
      expect(log).toEqual([]);
    }
  });
});
