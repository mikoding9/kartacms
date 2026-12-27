import type { MapGeoJSONFeature, Map as MapLibreMap, Point } from "maplibre-gl";
import { describe, expect, it, vi } from "vitest";
import { atMost, featuresAt } from "./featuresAt.ts";

const feature = (id: string, type: string, x = 0, radius = 5) =>
  ({
    id,
    layer: { id, type, paint: { "circle-radius": radius, "circle-stroke-width": 1 } },
    geometry: { type: "Point", coordinates: [x, 0] },
  }) as unknown as MapGeoJSONFeature;

interface Fake {
  /** What MapLibre finds at the point, and in a box. */
  exact?: MapGeoJSONFeature[];
  box?: MapGeoJSONFeature[];
  /** The style's `circle-radius` of the two circle layers. */
  radius?: { low?: unknown; top?: unknown };
  /** Places behind the globe, by their longitude. */
  behind?: number[];
  circles?: boolean;
}

/** One degree is one pixel; `land` is a fill, `low` and `top` are circles. */
function fakeMap(projection: string, { exact = [], box = [], ...fake }: Fake = {}) {
  const query = vi.fn((where: unknown, options?: { layers?: string[] }) =>
    (Array.isArray(where) ? box : exact).filter(
      ({ layer }) => !options?.layers || options.layers.includes(layer.id),
    ),
  );
  const circles = fake.circles === false ? [] : ["low", "top"];
  const radius: Record<string, unknown> = { low: 5, top: 20, ...fake.radius };
  const map = {
    queryRenderedFeatures: query,
    getProjection: () => ({ type: projection }),
    getLayersOrder: () => ["land", ...circles],
    getZoom: () => 2,
    getLayer: (id: string) => ({ id, type: id === "land" ? "fill" : "circle" }),
    getLayoutProperty: () => undefined,
    getPaintProperty: (id: string, name: string) => (name === "circle-radius" ? radius[id] : 1),
    project: ([x, y]: [number, number]) => ({ x, y }),
    // From behind the globe, the place in front at the same point comes back.
    unproject: ([x, y]: [number, number]) => ({
      lng: fake.behind?.includes(x) ? x + 40 : x,
      lat: y,
    }),
  } as unknown as MapLibreMap;
  /** The boxes asked: half their width, and the layers. */
  const boxes = () =>
    query.mock.calls
      .filter(([where]) => Array.isArray(where))
      .map(([where, options]) => {
        const [[left], [right]] = where as [[number, number], [number, number]];
        return { half: (right - left) / 2, layers: options?.layers };
      });
  return { map, query, boxes };
}
const at = { x: 0, y: 0 } as Point;
const ids = (features: MapGeoJSONFeature[]) => features.map(({ id }) => id);

describe("featuresAt", () => {
  it("asks once on a flat map", () => {
    const { map, query } = fakeMap("mercator", { exact: [feature("low", "circle")] });
    expect(ids(featuresAt(map, at))).toEqual(["low"]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("leaves heat maps out, flat and on the globe: none of their points is pointed at", () => {
    for (const projection of ["mercator", "globe"]) {
      const { map, query } = fakeMap(projection, {
        exact: [feature("heat", "heatmap"), feature("land", "fill")],
        circles: false,
      });
      map.getLayersOrder = () => ["land", "heat"];
      map.getLayer = ((id: string) => ({ id, type: id === "land" ? "fill" : "heatmap" })) as never;
      expect(ids(featuresAt(map, at))).toEqual(["land"]);
      expect(query).toHaveBeenCalledTimes(1);
    }
  });

  it("asks once on a globe without circles", () => {
    const land = feature("land", "fill");
    const { map, query } = fakeMap("globe", { exact: [land], circles: false });
    expect(ids(featuresAt(map, at))).toEqual(["land"]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("finds the outer part of a circle on the globe, in the order drawn", () => {
    const land = feature("land", "fill");
    const low = feature("low", "circle", 2);
    const top = feature("top", "circle", 20, 20);
    const { map } = fakeMap("globe", { exact: [low, land], box: [low, top] });
    expect(ids(featuresAt(map, at))).toEqual(["top", "low", "land"]);
  });

  it("leaves out what is only near", () => {
    const land = feature("land", "fill");
    const { map } = fakeMap("globe", { box: [land, feature("top", "circle", 27, 20)] });
    expect(featuresAt(map, at)).toEqual([]);
  });

  it("looks only as far as each layer's circles reach, and only at circles", () => {
    const { map, query, boxes } = fakeMap("globe");
    featuresAt(map, at);
    // The radius, the stroke of 1, and a pixel to spare.
    expect(boxes()).toEqual([
      { half: 7, layers: ["low"] },
      { half: 22, layers: ["top"] },
    ]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("looks once for layers of one size, and far where a size is not plain to see", () => {
    const byZoom = ["interpolate", ["linear"], ["zoom"], 0, 2, 10, 5];
    const one = fakeMap("globe", { radius: { top: byZoom } });
    featuresAt(one.map, at);
    expect(one.boxes()).toEqual([{ half: 7, layers: ["low", "top"] }]);
    const other = fakeMap("globe", { radius: { top: ["*", 2, ["get", "size"]] } });
    featuresAt(other.map, at);
    expect(other.boxes()).toEqual([
      { half: 7, layers: ["low"] },
      { half: 60, layers: ["top"] },
    ]);
  });

  it("leaves out a circle behind the globe", () => {
    const behind = feature("top", "circle", 3);
    const front = feature("low", "circle", 2);
    const { map } = fakeMap("globe", { exact: [behind], box: [behind, front], behind: [3] });
    expect(ids(featuresAt(map, at))).toEqual(["low"]);
  });

  it("leaves out a circle that MapLibre finds beside the globe, far from where it is drawn", () => {
    const land = feature("land", "fill");
    const away = feature("top", "circle", 80, 20);
    const { map, query } = fakeMap("globe", { exact: [away, land] });
    expect(ids(featuresAt(map, at))).toEqual(["land"]);
    // At the point, MapLibre is asked for the rest only.
    expect(query).toHaveBeenCalledWith(at, { layers: ["land"] });
    // And where it is asked for circles, of a size not plain to see, each is checked.
    const unsure = fakeMap("globe", { exact: [away, land], radius: { top: ["get", "size"] } });
    expect(ids(featuresAt(unsure.map, at))).toEqual(["land"]);
    expect(unsure.query).toHaveBeenCalledWith(at, { layers: ["land", "top"] });
  });

  it("keeps the flat middle of a circle larger than the box, where its size was not plain", () => {
    const huge = feature("top", "circle", 70, 90);
    const radius = { top: ["get", "size"] };
    const { map } = fakeMap("globe", { exact: [huge], radius });
    expect(ids(featuresAt(map, at))).toEqual(["top"]);
    // Not twice where the box finds it too.
    const near = feature("top", "circle", 50, 90);
    const both = fakeMap("globe", { exact: [near], box: [near], radius });
    expect(ids(featuresAt(both.map, at))).toEqual(["top"]);
  });
});

describe("atMost", () => {
  it("knows a number, and the usual value where none is set", () => {
    expect(atMost(7, 5, 2)).toBe(7);
    expect(atMost(undefined, 5, 2)).toBe(5);
  });

  it("takes the largest of what an expression chooses among", () => {
    expect(atMost(["interpolate", ["linear"], ["zoom"], 0, 2, 10, 12, 20, 6], 5, 2)).toBe(12);
    expect(atMost(["interpolate", ["exponential", 2], ["get", "n"], 0, 2, 10, 9], 5, 2)).toBe(9);
    expect(atMost(["step", ["get", "n"], 3, 10, 8, 100, 4], 5, 2)).toBe(8);
    expect(atMost(["match", ["get", "kind"], "a", 4, ["b", "c"], 11, 6], 5, 2)).toBe(11);
    expect(atMost(["match", ["get", "kind"], "a", 4, 16], 5, 2)).toBe(16);
    expect(atMost(["case", ["has", "n"], 4, ["has", "m"], 13, 6], 5, 2)).toBe(13);
    expect(atMost(["case", ["has", "n"], ["step", ["get", "n"], 3, 5, 14], 6], 5, 2)).toBe(14);
    expect(atMost(["coalesce", ["literal", 3], 9], 5, 2)).toBe(9);
  });

  it("looks at the stops around this zoom only", () => {
    const grows = ["interpolate", ["linear"], ["zoom"], 4, 6, 12, 18, 16, 40];
    expect(atMost(grows, 5, 2)).toBe(6);
    expect(atMost(grows, 5, 4)).toBe(18);
    expect(atMost(grows, 5, 11.9)).toBe(18);
    expect(atMost(grows, 5, 12)).toBe(40);
    expect(atMost(grows, 5, 20)).toBe(40);
    const steps = ["step", ["zoom"], 3, 5, 8, 10, 30];
    expect(atMost(steps, 5, 4.9)).toBe(3);
    expect(atMost(steps, 5, 5)).toBe(8);
    expect(atMost(steps, 5, 14)).toBe(30);
    // As the style form writes a size from a field that grows when zooming in.
    const field = (small: number, large: number) => [
      "interpolate",
      ["linear"],
      ["sqrt", ["max", 0, ["get", "n"]]],
      0,
      small,
      1,
      large,
    ];
    const both = ["interpolate", ["linear"], ["zoom"], 3, field(2, 10), 9, field(6, 30)];
    expect(atMost(both, 5, 1)).toBe(10);
    expect(atMost(both, 5, 6)).toBe(30);
  });

  it("does not guess", () => {
    expect(atMost(["get", "size"], 5, 2)).toBeNull();
    expect(atMost(["*", 2, ["get", "size"]], 5, 2)).toBeNull();
    expect(atMost(["case", ["has", "n"], ["get", "n"], 6], 5, 2)).toBeNull();
    expect(
      atMost(["interpolate", ["cubic-bezier", 0, 2, 1, 2], ["zoom"], 0, 2, 10, 5], 5, 2),
    ).toBeNull();
    expect(atMost({ stops: [[0, 1]] }, 5, 2)).toBeNull();
  });
});
