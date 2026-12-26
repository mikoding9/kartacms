import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { fetchFont, usePictures } from "./hooks.ts";

const answer = () => vi.fn<typeof fetch>(async () => new Response("x"));
const sent = (fetchImpl: ReturnType<typeof answer>) =>
  new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization");
const id = "00000000-0000-4000-8000-000000000001";

describe("the pictures and fonts of a page (D-223)", () => {
  it("sends the token for those of a private map", async () => {
    URL.createObjectURL = () => "blob:x";
    URL.revokeObjectURL = () => {};
    const pictures = answer();
    const { result } = renderHook(() =>
      usePictures(`${window.location.origin}/pub/maps/m/images/`, () => "tok", pictures),
    );
    expect(await result.current("a.png")).toBe("blob:x");
    expect(sent(pictures)).toBe("Bearer tok");
    const fonts = answer();
    await fetchFont("/pub/maps/m/images/", id, "tok", fonts);
    expect(fonts.mock.calls[0]?.[0]).toBe(`/pub/maps/m/fonts/${id}`);
    expect(sent(fonts)).toBe("Bearer tok");
  });

  it("never sends it to another address", async () => {
    for (const base of [
      "https://other.example/images/",
      "//other.example/pub/maps/m/images/",
      "https://other.example/pub/maps/m/images/",
      "/\\other.example/pub/images/",
    ]) {
      const pictures = answer();
      const { result } = renderHook(() => usePictures(base, () => "tok", pictures));
      expect(result.current("a.png")).toBe(`${base}a.png`);
      expect(pictures).not.toHaveBeenCalled();
      const fonts = answer();
      await fetchFont(base, id, "tok", fonts);
      expect(sent(fonts)).toBeNull();
    }
  });
});
