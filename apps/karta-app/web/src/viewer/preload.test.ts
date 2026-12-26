import { describe, expect, it } from "vitest";
import { type BuiltFile, preloadScript, scriptsOf } from "./preload.ts";

const chunk = (fileName: string, imports: string[] = [], module?: string): BuiltFile => ({
  type: "chunk",
  fileName,
  imports,
  facadeModuleId: module ?? null,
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

describe("preloadScript", () => {
  /** Runs the script on a page at `path`, and gives the links it added. */
  function linksAt(path: string): HTMLLinkElement[] {
    window.history.replaceState(null, "", path);
    document.head.innerHTML = "";
    new Function(preloadScript(["/assets/ViewerApp.js", "/assets/maplibre.js"]))();
    return [...document.head.querySelectorAll("link")];
  }

  it("asks for the files on a map's page, as the page's own script would", () => {
    const links = linksAt("/m/rivers");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/assets/ViewerApp.js",
      "/assets/maplibre.js",
    ]);
    for (const link of links) {
      expect(link.rel).toBe("modulepreload");
      expect(link.crossOrigin).toBe("");
    }
  });

  it("asks for nothing on the catalogue, a preview or the page without a map", () => {
    for (const path of ["/explore", "/explore/maps/rivers", "/preview/abc", "/m/", "/m"])
      expect(linksAt(path)).toEqual([]);
  });
});
