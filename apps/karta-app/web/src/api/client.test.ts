import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "./client.ts";

const answer = (status: number, body: string) =>
  vi.stubGlobal("fetch", async () => new Response(body, { status }));
const failure = async () => {
  const error = await api("/api/x").catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
};

afterEach(() => vi.unstubAllGlobals());

describe("api errors", () => {
  it("keeps the server's own message", async () => {
    answer(500, JSON.stringify({ error: "internal", message: "The disk is full." }));
    expect(await failure()).toMatchObject({ code: "internal", message: "The disk is full." });
  });

  it.each([
    [500, /^Something went wrong on the server\. Try again in a moment\./],
    [502, /^Something went wrong on the server\./],
    [413, /^This is too large for the server\. Make it smaller/],
    [429, /Try again in a minute\.$/],
    [404, /^The server refused this \(404\)\. Reload the page/],
  ])("says what a %i without a message means, and what to do", async (status, message) => {
    answer(status, "<html>Error</html>");
    const error = await failure();
    expect(error.code).toBe(`http_${status}`);
    expect(error.message).toMatch(message);
  });
});
