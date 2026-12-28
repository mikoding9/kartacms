// Run with `node --test scripts/page-size.test.mjs`. No build is read: the manifest is made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  annotation,
  compare,
  measure,
  message,
  pageFiles,
  sizes,
  withoutHash,
} from "./page-size.mjs";

/** A build like the real one, in small: two pages, shared chunks, other pages behind the entry. */
const manifest = {
  "viewer.html": {
    file: "assets/viewer-AAAAAAAA.js",
    isEntry: true,
    imports: ["_react-BBBBBBBB.js"],
    dynamicImports: ["src/explore/explore-page.tsx", "src/viewer/ViewerApp.tsx"],
  },
  "_react-BBBBBBBB.js": { file: "assets/react-BBBBBBBB.js" },
  "src/viewer/ViewerApp.tsx": {
    file: "assets/ViewerApp-CCCCCCCC.js",
    isDynamicEntry: true,
    // The entry again: chunks may import each other in a circle.
    imports: ["_react-BBBBBBBB.js", "_maplibre-DDDDDDDD.js", "viewer.html"],
    dynamicImports: ["src/page/parts.tsx"],
    css: ["assets/ViewerApp-EEEEEEEE.css"],
  },
  "_maplibre-DDDDDDDD.js": {
    file: "assets/maplibre-DDDDDDDD.js",
    css: ["assets/maplibre-FFFFFFFF.css"],
    assets: ["assets/maplibre-gl-worker-GGGGGGGG.mjs", "assets/inter-latin-HHHHHHHH.woff2"],
  },
  "src/viewer/gl.ts": { file: "assets/gl-IIIIIIII.js" },
  "src/page/parts.tsx": {
    file: "assets/parts-JJJJJJJJ.js",
    isDynamicEntry: true,
    imports: ["_maplibre-DDDDDDDD.js", "_charts-KKKKKKKK.js"],
    dynamicImports: ["src/page/ownCss.ts"],
  },
  "_charts-KKKKKKKK.js": { file: "assets/charts-KKKKKKKK.js" },
  "src/page/ownCss.ts": { file: "assets/ownCss-LLLLLLLL.js", isDynamicEntry: true },
  "src/explore/explore-page.tsx": {
    file: "assets/explore-page-MMMMMMMM.js",
    isDynamicEntry: true,
    imports: ["_react-BBBBBBBB.js"],
    dynamicImports: ["src/explore/PreviewMap.tsx"],
  },
  "src/explore/PreviewMap.tsx": { file: "assets/PreviewMap-NNNNNNNN.js", isDynamicEntry: true },
  "index.html": {
    file: "assets/main-OOOOOOOO.js",
    isEntry: true,
    imports: ["_react-BBBBBBBB.js"],
    dynamicImports: ["src/page/parts.tsx"],
    css: ["assets/main-PPPPPPPP.css"],
  },
};
const viewer = {
  html: "viewer.html",
  start: ["src/viewer/ViewerApp.tsx", "src/viewer/gl.ts"],
};

test("a name loses its hash, and only its hash", () => {
  assert.equal(withoutHash("assets/maplibre-Cy3Vkivp.js"), "assets/maplibre.js");
  assert.equal(withoutHash("assets/browser--k2LOLYJ.js"), "assets/browser.js");
  assert.equal(
    withoutHash("assets/maplibre-gl-worker-twojjfEQ.mjs"),
    "assets/maplibre-gl-worker.mjs",
  );
  assert.equal(withoutHash("viewer.html"), "viewer.html");
});

test("the first load is the page, what it imports at the start, their CSS and the worker", () => {
  const { first, later } = pageFiles(manifest, viewer);
  assert.deepEqual(first.toSorted(), [
    "assets/ViewerApp-CCCCCCCC.js",
    "assets/ViewerApp-EEEEEEEE.css",
    "assets/gl-IIIIIIII.js",
    "assets/maplibre-DDDDDDDD.js",
    "assets/maplibre-FFFFFFFF.css",
    "assets/maplibre-gl-worker-GGGGGGGG.mjs",
    "assets/react-BBBBBBBB.js",
    "assets/viewer-AAAAAAAA.js",
    "viewer.html",
  ]);
  // Without the other pages of the entry, and without what the first load has already.
  assert.deepEqual(later.toSorted(), [
    "assets/charts-KKKKKKKK.js",
    "assets/ownCss-LLLLLLLL.js",
    "assets/parts-JJJJJJJJ.js",
  ]);
});

test("code that moves into the first load is counted there", () => {
  const moved = structuredClone(manifest);
  moved["src/viewer/ViewerApp.tsx"].imports.push("src/page/parts.tsx");
  const { first, later } = pageFiles(moved, viewer);
  assert.ok(first.includes("assets/parts-JJJJJJJJ.js"));
  assert.ok(first.includes("assets/charts-KKKKKKKK.js"));
  assert.deepEqual(later, ["assets/ownCss-LLLLLLLL.js"]);
});

test("a start file that is gone is an error, not a smaller page", () => {
  const { "src/viewer/ViewerApp.tsx": _, ...without } = manifest;
  assert.throws(() => pageFiles(without, viewer), /ViewerApp\.tsx is not in Vite's manifest/);
});

test("sizes are by name without hash, and files sharing a name are added up", () => {
  const sizeOf = (file) => file.length;
  assert.deepEqual(sizes(["assets/a-AAAAAAAA.js", "assets/a-BBBBBBBB.js", "b.html"], sizeOf), {
    "assets/a.js": 40,
    "b.html": 6,
  });
  const measured = measure(manifest, () => 100);
  assert.equal(measured.viewer.firstLoad, 900);
  assert.equal(measured.viewer.onDemand, 300);
  assert.equal(measured.panel.firstLoad, 400);
  assert.equal(measured.viewer.files["assets/maplibre.js"], 100);
});

const build = (files) => ({
  viewer: { firstLoad: Object.values(files).reduce((a, b) => a + b, 0), onDemand: 0, files },
  panel: { firstLoad: 0 },
});
const baseline = build({
  "assets/maplibre.js": 800,
  "assets/ViewerApp.js": 150,
  "viewer.html": 50,
});

test("within 5% either way says nothing", () => {
  for (const app of [100, 150, 200, 199]) {
    const result = compare(
      baseline,
      build({ ...baseline.viewer.files, "assets/ViewerApp.js": app }),
    );
    assert.equal(result.verdict, "same", `${app}`);
    assert.equal(message(result), undefined);
  }
});

test("more than 5% larger is a warning that names the files and the way to accept it", () => {
  const result = compare(
    baseline,
    build({ "assets/maplibre.js": 810, "assets/ViewerApp.js": 150, "assets/charts.js": 2048 }),
  );
  assert.equal(result.verdict, "grew");
  assert.deepEqual(
    result.moved.map((f) => f.name),
    ["assets/charts.js", "viewer.html", "assets/maplibre.js"],
  );
  const said = message(result);
  assert.equal(said.level, "warning");
  assert.match(said.lines.join("\n"), /assets\/charts\.js: new, 2\.0 kB/);
  assert.match(said.lines.join("\n"), /viewer\.html: gone/);
  assert.match(said.lines.join("\n"), /pnpm size --update/);
  const line = annotation(said, "apps/karta-app/web/page-size.json");
  assert.match(line, /^::warning file=apps\/karta-app\/web\/page-size\.json,title=[^:]+::/);
  assert.ok(!line.includes("\n"));
  assert.ok(line.includes("%0A") && line.includes("%25"));
});

test("more than 5% smaller is a notice to write the baseline again", () => {
  const result = compare(baseline, build({ ...baseline.viewer.files, "assets/maplibre.js": 700 }));
  assert.equal(result.verdict, "shrank");
  const said = message(result);
  assert.equal(said.level, "notice");
  assert.match(said.lines.join("\n"), /pnpm size --update/);
});

test("the panel is compared too, under its own name", () => {
  const panel = (files) => ({
    ...baseline,
    panel: { firstLoad: Object.values(files).reduce((a, b) => a + b, 0), files },
  });
  const small = panel({ "assets/main.js": 300 });
  assert.equal(message(compare(small, small, "panel")), undefined);
  const said = message(
    compare(small, panel({ "assets/main.js": 300, "assets/maplibre.js": 800 }), "panel"),
  );
  assert.match(said.title, /^The admin panel grew/);
  assert.match(said.lines.join("\n"), /assets\/maplibre\.js: new/);
});
