import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { glyphsDir } from "../testing/pub.js";
import { isFontFile } from "./fonts.js";
import {
  DEFAULT_GLYPHS_DIR,
  GLYPH_RANGES,
  isGlyphRange,
  loadBundledGlyphs,
  parseFontStack,
} from "./glyphs.js";
import { checkIconName, iconKey, iconNameFromFilename } from "./sprites.js";

describe("glyph ranges and font stacks (D-064)", () => {
  it("has the 256 standard ranges", () => {
    expect(GLYPH_RANGES).toHaveLength(256);
    expect(GLYPH_RANGES[0]).toBe("0-255");
    expect(GLYPH_RANGES[255]).toBe("65280-65535");
    expect(isGlyphRange("256-511")).toBe(true);
    for (const bad of ["0-254", "256-512", "0255", " 0-255", "0-255 ", "00-255", "1e2-255"]) {
      expect(isGlyphRange(bad), bad).toBe(false);
    }
  });

  it("splits a font stack on commas and trims the names", () => {
    expect(parseFontStack("Noto Sans Regular, Arial Unicode MS Regular,,")).toEqual([
      "Noto Sans Regular",
      "Arial Unicode MS Regular",
    ]);
  });
});

describe("loadBundledGlyphs", () => {
  it("lists each subdirectory holding 0-255.pbf as a font, and reads its ranges", async () => {
    const dir = glyphsDir(["Noto Sans Regular", "Noto Sans Bold"]);
    mkdirSync(join(dir, "Not A Font"));
    writeFileSync(join(dir, "README"), "x");
    const glyphs = loadBundledGlyphs(dir);
    expect(glyphs.fonts).toEqual(["Noto Sans Bold", "Noto Sans Regular"]);
    expect(glyphs.has("Not A Font")).toBe(false);
    expect(new TextDecoder().decode(await glyphs.read("Noto Sans Bold", "256-511"))).toBe(
      "Noto Sans Bold/256-511",
    );
    expect(await glyphs.read("Noto Sans Bold", "512-767")).toBeUndefined();
    expect(await glyphs.read("Noto Sans Bold", "../../x")).toBeUndefined();
    expect(await glyphs.read("..", "0-255")).toBeUndefined();
  });

  it("warns and serves nothing when the dir is missing", () => {
    const logs: string[] = [];
    const glyphs = loadBundledGlyphs("/nonexistent/karta-glyphs", (m) => logs.push(m));
    expect(glyphs.fonts).toEqual([]);
    expect(logs[0]).toMatch(/No bundled glyphs at \/nonexistent\/karta-glyphs/);
  });

  it("defaults to apps/karta-app/server/glyphs", () => {
    expect(DEFAULT_GLYPHS_DIR.replace(/\\/g, "/")).toMatch(/apps\/karta-app\/server\/glyphs$/);
  });
});

describe("isFontFile", () => {
  const withTag = (tag: number[]) => new Uint8Array([...tag, ...new Array(20).fill(0)]);
  it("accepts TrueType and OpenType signatures", () => {
    expect(isFontFile(withTag([0, 1, 0, 0]))).toBe(true);
    expect(isFontFile(withTag([..."OTTO"].map((c) => c.charCodeAt(0))))).toBe(true);
    expect(isFontFile(withTag([..."true"].map((c) => c.charCodeAt(0))))).toBe(true);
  });
  it("refuses everything else", () => {
    expect(isFontFile(withTag([..."wOFF"].map((c) => c.charCodeAt(0))))).toBe(false);
    expect(isFontFile(withTag([..."ttcf"].map((c) => c.charCodeAt(0))))).toBe(false);
    expect(isFontFile(new TextEncoder().encode("<svg></svg> and more text"))).toBe(false);
    expect(isFontFile(new Uint8Array([0, 1, 0, 0]))).toBe(false); // too short
  });
});

describe("icon names (D-063)", () => {
  it("derives a name from the file name", () => {
    expect(iconNameFromFilename("Park Bench.svg")).toBe("park-bench");
    expect(iconNameFromFilename("dir/Café_2.SVG")).toBe("cafe_2");
    expect(iconNameFromFilename("--x--.svg")).toBe("x");
    expect(iconNameFromFilename("☃.svg")).toBe("");
    expect(iconNameFromFilename(`${"a".repeat(80)}.svg`)).toHaveLength(64);
  });
  it("checks a given name", () => {
    expect(checkIconName("bench_2-a")).toBe("bench_2-a");
    for (const bad of ["", "Bench", "a b", "a:b", "x".repeat(65)]) {
      expect(() => checkIconName(bad), bad).toThrow(/not a valid icon name/);
    }
  });
  it("stores icons under the set", () => {
    expect(iconKey("s1", "i1")).toBe("sprites/s1/icons/i1.svg");
  });
});
