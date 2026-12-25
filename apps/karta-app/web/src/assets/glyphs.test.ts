import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceCharacters, drawGlyph, type Glyph, parseGlyphs, sampleParts } from "./glyphs.ts";

/** A length-delimited field (all under 128 bytes). */
const field = (number: number, bytes: number[]) => [number * 8 + 2, bytes.length, ...bytes];
const solid = Array.from({ length: 56 }, () => 255);
// An "A", 2 wide and 1 high, 1 to the right and 3 below the top line, moving on by 5.
const A = [8, 65, ...field(2, solid), 24, 2, 32, 1, 40, 2, 48, 5, 56, 5];
const FILE = new Uint8Array(field(1, [...field(1, [78]), ...field(3, A)]));

afterEach(() => vi.unstubAllGlobals());

describe("glyph files", () => {
  it("reads the glyphs", () => {
    expect(parseGlyphs(FILE).get(65)).toEqual({
      bitmap: new Uint8Array(solid),
      width: 2,
      height: 1,
      left: 1,
      top: -3,
      advance: 5,
    });
    expect(parseGlyphs(new Uint8Array()).size).toBe(0);
    expect(() => parseGlyphs(FILE.subarray(0, 1))).toThrow("ends too soon");
  });

  it("draws a glyph where it stands", () => {
    const alpha = new Uint8ClampedArray(20 * 20);
    drawGlyph(alpha, 20, 20, parseGlyphs(FILE).get(65) as Glyph, 5, 5, 1);
    // Its box, with the blank edge, starts at (5 + 1 - 3, 5 + 3 - 3) and is 8 × 7.
    expect(alpha[8 * 20 + 6]).toBe(255);
    expect(alpha[5 * 20 + 2]).toBe(0);
    expect(alpha[12 * 20 + 6]).toBe(0);
  });

  it("tells the font's characters from the device's and the missing", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return url.endsWith("/0-255.pbf") ? new Response(FILE) : new Response(null, { status: 404 });
    });
    const kinds = async (text: string) =>
      (await sampleParts("My Font", text)).map((part) => `${part.text} ${part.kind}`);
    // No file for a range: MapLibre draws it with the device's font.
    expect(await kinds("AB東Я")).toEqual(["A glyph", "B missing", "東 device", "Я device"]);
    expect(await kinds("A")).toEqual(["A glyph"]);
    expect(fetched).toEqual([
      "/pub/fonts/My%20Font/0-255.pbf",
      "/pub/fonts/My%20Font/1024-1279.pbf",
    ]);
    expect(deviceCharacters("Aक東東😀")).toEqual(["क", "東", "😀"]);
  });
});
