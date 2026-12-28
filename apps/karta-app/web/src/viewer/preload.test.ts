import { afterEach, describe, expect, it, vi } from "vitest";
import { takeEarlyStyle } from "./opening.ts";
import { type BuiltFile, FIRST_TILES, preloadScript, scriptsOf, stylesOf } from "./preload.ts";

const chunk = (fileName: string, imports: string[] = [], module?: string): BuiltFile => ({
  type: "chunk",
  fileName,
  imports,
  moduleIds: module ? [`/web/node_modules/other.js`, module] : [],
});

const bundle: Record<string, BuiltFile> = Object.fromEntries(
  [
    chunk("assets/viewer.js", ["assets/react.js"], "/web/viewer.html"),
    chunk(
      "assets/ViewerApp.js",
      ["assets/react.js", "assets/maplibre.js", "assets/Legend.js"],
      "/web/src/viewer/ViewerApp.tsx",
    ),
    chunk("assets/Legend.js", ["assets/react.js", "assets/format.js"]),
    chunk("assets/format.js"),
    chunk("assets/maplibre.js"),
    chunk("assets/react.js"),
    chunk("assets/explore.js", ["assets/react.js"], "/web/src/explore/explore-page.tsx"),
    { type: "asset", fileName: "assets/viewer.css" },
  ].map((file) => [file.fileName, file]),
);

describe("scriptsOf", () => {
  it("gives the module's chunk and everything it imports, each once", () => {
    expect(scriptsOf(bundle, "/viewer/ViewerApp.tsx").sort()).toEqual([
      "assets/Legend.js",
      "assets/ViewerApp.js",
      "assets/format.js",
      "assets/maplibre.js",
      "assets/react.js",
    ]);
  });

  it("gives nothing for a module the build doesn't have", () => {
    expect(scriptsOf(bundle, "/viewer/Missing.tsx")).toEqual([]);
  });
});

describe("stylesOf", () => {
  it("gives the stylesheets of the scripts, each once", () => {
    const css = (...names: string[]) => ({ importedCss: new Set(names) });
    const styled = {
      a: { ...chunk("a"), viteMetadata: css("map.css", "viewer.css") },
      b: { ...chunk("b"), viteMetadata: css("map.css") },
      c: chunk("c"),
    };
    expect(stylesOf(styled, ["a", "b", "c"])).toEqual(["map.css", "viewer.css"]);
  });
});

describe("preloadScript", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Runs the script on a page at `path`: the links it added, and what it asked for. */
  function run(path: string) {
    window.history.replaceState(null, "", path);
    document.head.innerHTML = "";
    const asked: unknown[][] = [];
    vi.stubGlobal("fetch", async (...args: unknown[]) => {
      asked.push(args);
      return new Response("{}");
    });
    const files = { scripts: ["/assets/maplibre.js"], styles: ["/assets/viewer.css"] };
    new Function(preloadScript({ ...files, worker: "/assets/worker.js" }))();
    return { links: [...document.head.querySelectorAll("link")], asked };
  }

  it("asks for the files, the style and the worker on a map's page", () => {
    const { links, asked } = run("/m/rivers?embed=1");
    expect(links.map((link) => [link.rel, link.getAttribute("href")])).toEqual([
      ["preload", "/assets/viewer.css"],
      ["modulepreload", "/assets/maplibre.js"],
    ]);
    // As the page's own script would, or they'd come twice.
    for (const link of links) expect(link.crossOrigin).toBe("");
    expect(asked).toEqual([
      ["/pub/maps/rivers/style.json", { credentials: "omit" }],
      ["/assets/worker.js", { priority: "low" }],
    ]);
    expect(takeEarlyStyle()).toBeInstanceOf(Promise);
    expect(takeEarlyStyle()).toBeUndefined();
  });

  it("leaves the style of a link with a key to the viewer", () => {
    expect(run("/m/rivers#key=abc").asked.map(([url]) => url)).toEqual(["/assets/worker.js"]);
  });

  it("asks for nothing on the catalogue, a preview or the page without a map", () => {
    for (const path of ["/explore", "/explore/maps/rivers", "/preview/abc", "/m/", "/m"])
      expect(run(path)).toEqual({ links: [], asked: [] });
  });
});

describe("FIRST_TILES", () => {
  const firstTiles = new Function(`return ${FIRST_TILES}`)() as (
    style: unknown,
    width: number,
    height: number,
  ) => string[];
  const source = {
    type: "vector",
    tiles: ["/t/{z}/{y}/{x}?map=m&build=b1"],
    minzoom: 0,
    maxzoom: 14,
    bounds: [106, -7, 107.5, -5.5],
  };
  const style = {
    center: [106.82, -6.22],
    zoom: 11,
    sources: { sites: source },
    layers: [{ id: "a", source: "sites" }],
  };
  const paths = (over: object, width = 412, height = 839) =>
    firstTiles({ ...style, ...over }, width, height).map((url) => url.split("?")[0]);

  it("gives the tiles that MapLibre asks for on a phone", () => {
    // As seen in a browser, for this view.
    expect(paths({}).sort()).toEqual([
      "/t/11/1058/1631",
      "/t/11/1058/1632",
      "/t/11/1059/1631",
      "/t/11/1059/1632",
      "/t/11/1060/1631",
      "/t/11/1060/1632",
    ]);
  });

  it("stays within the source's last zoom and its bounds", () => {
    expect(paths({ zoom: 16 }).every((path) => path?.startsWith("/t/14/"))).toBe(true);
    expect(paths({ sources: { sites: { ...source, bounds: [0, 0, 1, 1] } } })).toEqual([]);
    expect(paths({ zoom: 3, sources: { sites: { ...source, minzoom: 5 } } })).toEqual([]);
  });

  it("asks for nothing that the browser doesn't keep, or the map doesn't show", () => {
    expect(paths({ sources: { sites: { ...source, tiles: ["/t/{z}/{y}/{x}"] } } })).toEqual([]);
    expect(paths({ sources: { sites: { ...source, type: "raster" } } })).toEqual([]);
    expect(
      paths({ layers: [{ id: "a", source: "sites", layout: { visibility: "none" } }] }),
    ).toEqual([]);
    expect(paths({ layers: [{ id: "a", source: "sites", minzoom: 12 }] })).toEqual([]);
  });

  it("leaves tilted, turned and round maps to MapLibre, and very large screens", () => {
    expect(paths({ pitch: 40 })).toEqual([]);
    expect(paths({ bearing: 10 })).toEqual([]);
    expect(paths({ projection: { type: "globe" } })).toEqual([]);
    expect(paths({ sources: { sites: { ...source, bounds: undefined } } }, 5000, 3000)).toEqual([]);
    expect(paths({ center: undefined })).toEqual([]);
  });
});
