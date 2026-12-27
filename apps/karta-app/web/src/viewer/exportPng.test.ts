import { describe, expect, it } from "vitest";
import { deriveLegend } from "../legend/derive.ts";
import { fitLines } from "../legend/drawLegend.ts";
import { attributionText, composeImage, pngFileName } from "./exportPng.ts";

/** A canvas that records what is drawn, in canvas pixels; jsdom has none. */
function recorder() {
  const texts: { text: string; x: number; y: number }[] = [];
  const boxes: { x: number; y: number; width: number; height: number }[] = [];
  let at = { x: 0, y: 0, scale: 1 };
  const saved: (typeof at)[] = [];
  const known: Record<string, unknown> = {
    save: () => saved.push({ ...at }),
    restore: () => {
      at = saved.pop() ?? at;
    },
    translate: (x: number, y: number) => {
      at = { ...at, x: at.x + x * at.scale, y: at.y + y * at.scale };
    },
    scale: (n: number) => {
      at = { ...at, scale: at.scale * n };
    },
    measureText: (text: string) => ({ width: text.length * 6 }),
    fillText: (text: string, x: number, y: number) =>
      texts.push({ text, x: at.x + x * at.scale, y: at.y + y * at.scale }),
    fillRect: (x: number, y: number, width: number, height: number) =>
      boxes.push({
        x: at.x + x * at.scale,
        y: at.y + y * at.scale,
        width: width * at.scale,
        height: height * at.scale,
      }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
  };
  const ctx = new Proxy(known, { get: (all, name) => all[name as string] ?? (() => {}) });
  const doc = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
  return { texts, boxes, doc: doc as unknown as Document };
}

describe("the colour behind the map (D-230)", () => {
  const draw = (background?: string) => {
    const done: string[] = [];
    const ctx = {
      set fillStyle(color: string) {
        done.push(color);
      },
      fillRect: (...box: number[]) => done.push(`rect ${box.join(" ")}`),
      drawImage: () => done.push("map"),
    };
    const doc = { createElement: () => ({ getContext: () => ctx }) } as unknown as Document;
    const source = { width: 40, height: 30 } as HTMLCanvasElement;
    composeImage(source, { title: "", attribution: "", pixelRatio: 1, background }, doc);
    return done;
  };

  it("is painted under the map, and not where none is chosen", () => {
    expect(draw("#101828")).toEqual(["#101828", "rect 0 0 40 30", "map"]);
    expect(draw()).toEqual(["map"]);
  });
});

describe("the legend on the picture (D-160)", () => {
  const layer = (color: unknown) => ({
    id: "c",
    type: "circle",
    paint: { "circle-color": color },
  });
  const legendOf = (color: unknown) => {
    const legend = deriveLegend({ layers: [layer(color)], locale: "en" });
    if (!legend) throw new Error("no legend");
    return legend;
  };
  const pairs = Array.from({ length: 60 }, (_, i) => [i, "red"]).flat();
  const compose = (size: [number, number], attribution: string, pixelRatio = 1) => {
    const record = recorder();
    const items = [
      { title: "Trees", legend: legendOf("green") },
      { title: "Parks", legend: legendOf(["match", ["get", "kind"], ...pairs, "grey"]) },
    ];
    const source = { width: size[0], height: size[1] } as HTMLCanvasElement;
    composeImage(source, { title: "City", attribution, pixelRatio, legend: items }, record.doc);
    return record;
  };

  it.each([1, 2])("stays in the lower half, and says what is left out, at %i×", (ratio) => {
    const { texts, boxes } = compose([800 * ratio, 600 * ratio], "© OSM", ratio);
    const all = texts.map((item) => item.text);
    expect(all.slice(0, 6)).toEqual(["City", "© OSM", "Trees", "Parks", "kind", "0"]);
    const rows = all.slice(5, -1).length;
    expect(all.at(-1)).toBe(`and ${61 - rows} more`);
    const panel = boxes[2];
    expect(panel?.x).toBe(6 * ratio);
    expect(panel?.height).toBeLessThanOrEqual(300 * ratio);
    expect((panel?.y ?? 0) + (panel?.height ?? 0)).toBe(594 * ratio);
  });

  it("moves above a long attribution, and is left out where nothing fits", () => {
    const { boxes } = compose([800, 600], "x".repeat(200));
    const [, attribution, panel] = boxes;
    expect((panel?.y ?? 0) + (panel?.height ?? 0)).toBeLessThan(attribution?.y ?? 0);
    expect(compose([300, 60], "© OSM").texts.map((item) => item.text)).toEqual(["City", "© OSM"]);
  });

  it("says how many rows the legend itself left out", () => {
    const row = { kind: "row" as const, symbols: [], text: "" };
    const more = { kind: "more" as const, count: 50 };
    expect(fitLines([row, more], 100)).toEqual({ shown: [row, more], more: 0 });
    expect(fitLines([row, row, more], 50)).toEqual({ shown: [row], more: 51 });
  });

  it("does not end on a heading", () => {
    const row = { kind: "row" as const, symbols: [], text: "" };
    const title = { kind: "title" as const, text: "" };
    expect(fitLines([row, title, row, row], 60)).toEqual({ shown: [row], more: 2 });
    expect(fitLines([row], 60)).toEqual({ shown: [row], more: 0 });
  });
});

describe("Download PNG (D-136)", () => {
  it("names the file after the map", () => {
    expect(pngFileName("city-parks")).toBe("city-parks.png");
    expect(pngFileName("Parks & Rivers, 2026!")).toBe("parks-rivers-2026.png");
    expect(pngFileName("—")).toBe("map.png");
  });

  it("reads the attribution as plain text", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<div class="maplibregl-ctrl-attrib-inner"><a href="#">© OpenStreetMap</a>\n  contributors | Parks</div>';
    expect(attributionText(container)).toBe("© OpenStreetMap contributors | Parks");
    expect(attributionText(document.createElement("div"))).toBe("");
  });
});
