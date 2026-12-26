// A map with 100 layers, the most a map can have: the style request, the viewer's first
// picture, the editor's opening, and how many requests each makes. On a desktop, without
// throttling, with nothing cached.
//
//   node scripts/speed-test/many-layers.mjs [LAYERS] [RUNS]     (100 layers, 3 runs)
import { chromium, median, openPage, untilColour } from "./browser.mjs";
import { APP, Api, row } from "./lib.mjs";
import { COLOUR, seedLayers } from "./seed.mjs";

const count = Number(process.argv[2] ?? 100);
const runs = Number(process.argv[3] ?? 3);
const api = await new Api().signIn();
const layers = await seedLayers(api, count);
const title = `Speed: ${count} layers`;
let map = (await api.call("GET", "/api/maps")).maps.find((m) => m.title === title);
if (!map) {
  map = (await api.call("POST", "/api/maps", { title, layerIds: layers.map((l) => l.id) })).map;
  await api.call("POST", `/api/maps/${map.id}/visibility`, { visibility: "public" });
}

const style = await new Api().time(`/pub/maps/${map.slug}/style.json`, 10);
console.log(
  `Style: ${style.ms} ms at best, ${style.median} ms in the middle, ${Math.round(style.bytes / 1024)} KB before compression`,
);

/** The path with every id, slug and tile address replaced, to count requests of one kind. */
const kind = (url) =>
  new URL(url).pathname
    .replace(/\/assets\/.*/, "/assets/…")
    .replace(/\/tiles\/.*/, "/tiles/…")
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")
    .replace(/speed-\d+(-layers)?/g, ":slug");

const browser = await chromium.launch();
async function open(path, cookies) {
  const { context, page, requests } = await openPage(browser, { cookies });
  const start = Date.now();
  await page.goto(APP + path, { waitUntil: "commit" });
  const shown = await untilColour(page.locator("canvas.maplibregl-canvas").first(), COLOUR, 0.0005);
  // Until nothing has come for a second.
  let last = 0;
  while (requests.length !== last) {
    last = requests.length;
    await page.waitForTimeout(1000);
  }
  const kinds = {};
  for (const r of requests) kinds[kind(r.url)] = (kinds[kind(r.url)] ?? 0) + 1;
  const result = {
    first: shown.seen - start,
    all: Math.max(...requests.map((r) => r.at)) - start,
    requests: requests.length,
    tiles: kinds["/ogc/collections/:slug/tiles/…"] ?? 0,
    kinds,
  };
  await context.close();
  return result;
}

console.log(row("Page", "Data first seen", "Last request done", "Requests", "Of them tiles"));
console.log(row("---", "---", "---", "---", "---"));
for (const [name, path, cookies] of [
  ["Viewer", `/m/${map.slug}`, undefined],
  ["Editor", `/maps/${map.id}`, api.cookies()],
]) {
  const results = [];
  for (let i = 0; i < runs; i++) results.push(await open(path, cookies));
  const of = (key) => median(results.map((r) => r[key]));
  const seconds = (key) => `${(of(key) / 1000).toFixed(1)} s`;
  console.log(row(name, seconds("first"), seconds("all"), of("requests"), of("tiles")));
  for (const [what, n] of Object.entries(results[0].kinds).sort((a, b) => b[1] - a[1]))
    if (n >= 3) console.error(`  ${String(n).padStart(4)}  ${what}`);
}
await browser.close();
