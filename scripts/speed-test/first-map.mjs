// The first map on a slow phone: a visitor opens a public map with nothing cached, on a
// phone's screen, with the processor slowed 4 times and the network of "Slow 4G".
//
//   node scripts/speed-test/first-map.mjs [RUNS]      (5 runs by default)
//
// It makes what it needs on the stack of scripts/browser-tests-stack.sh: a public map with one
// vector layer of four squares, and the sample data map (D-219), made public.
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  devices,
  firstPaint,
  kb,
  median,
  openPage,
  SLOW_4G,
  untilColour,
} from "./browser.mjs";
import { APP, Api, row, wait } from "./lib.mjs";

const runs = Number(process.argv[2] ?? 5);
const COLOUR = "#e0007a";
const api = await new Api().signIn();

async function simpleMap() {
  const found = (await api.call("GET", "/api/maps")).maps.find(
    (m) => m.title === "Speed: one layer",
  );
  if (found) return found;
  const features = [0, 1, 2, 3].map((i) => {
    const [x, y] = [10 + (i % 2) * 0.5, 50 + Math.floor(i / 2) * 0.5];
    const ring = [
      [x, y],
      [x + 0.45, y],
      [x + 0.45, y + 0.45],
      [x, y + 0.45],
      [x, y],
    ];
    return {
      type: "Feature",
      properties: { name: `Field ${i + 1}` },
      geometry: { type: "Polygon", coordinates: [ring] },
    };
  });
  const file = join(tmpdir(), "speed_fields.geojson");
  writeFileSync(file, JSON.stringify({ type: "FeatureCollection", features }));
  const { layerId } = await api.upload(file, "application/geo+json");
  const { styles } = await api.call("GET", `/api/layers/${layerId}/styles`);
  const fill = {
    id: "fill",
    type: "fill",
    paint: { "fill-color": COLOUR, "fill-antialias": false },
  };
  await api.call("PATCH", `/api/layers/${layerId}/styles/${styles[0].id}`, {
    spec: { layers: [fill] },
  });
  const { map } = await api.call("POST", "/api/maps", {
    title: "Speed: one layer",
    layerIds: [layerId],
  });
  await api.call("POST", `/api/maps/${map.id}/visibility`, { visibility: "public" });
  return map;
}

async function sampleMap() {
  let { sample } = await api.call("GET", "/api/sample");
  if (!sample) await api.call("POST", "/api/sample", {});
  while (sample?.state !== "ready") {
    await wait(1000);
    sample = (await api.call("GET", "/api/sample")).sample;
    if (sample?.state === "failed") throw new Error(`The sample data failed: ${sample.error}`);
  }
  await api.call("POST", `/api/maps/${sample.map.id}/visibility`, { visibility: "public" });
  return (await api.call("GET", `/api/maps/${sample.map.id}`)).map;
}

const browser = await chromium.launch();

async function visit(map, colour, atLeast) {
  const { context, page, requests } = await openPage(browser, {
    device: devices["Pixel 7"],
    network: SLOW_4G,
    cpu: 4,
  });
  const start = Date.now();
  await page.goto(`${APP}/m/${map.slug}`, { waitUntil: "commit" });
  const shown = await untilColour(
    page.getByRole("region", { name: `Map: ${map.title}` }),
    colour,
    atLeast,
  );
  const before = requests.filter((r) => r.at <= shown.seen);
  const paint = await firstPaint(page);
  await page.waitForLoadState("networkidle").catch(() => {});
  const result = {
    paint,
    // The data was drawn between the two: a picture of the map takes a while too.
    asked: shown.asked - start,
    data: shown.seen - start,
    requests: before.length,
    kb: kb(before),
    allRequests: requests.length,
    allKb: kb(requests),
    largest: [...requests].sort((a, b) => b.bytes - a.bytes).slice(0, 6),
  };
  await context.close();
  return result;
}

const cases = [
  ["One vector layer", await simpleMap(), COLOUR, 0.02],
  // The shallow earthquakes' yellow, as in the browser test of the sample data.
  ["The sample data map", await sampleMap(), "#c69c2d", 0.001],
];
console.log(
  row(
    "Map",
    "First paint",
    "Data drawn",
    "Requests until then",
    "Transferred until then",
    "In all",
  ),
);
console.log(row("---", "---", "---", "---", "---", "---"));
for (const [name, map, colour, atLeast] of cases) {
  const results = [];
  for (let i = 0; i < runs; i++) results.push(await visit(map, colour, atLeast));
  const of = (key) => median(results.map((r) => r[key]));
  const range = (key) => {
    const all = results.map((r) => r[key] / 1000);
    return `${(of(key) / 1000).toFixed(1)} s (${Math.min(...all).toFixed(1)} to ${Math.max(...all).toFixed(1)})`;
  };
  console.log(
    row(
      name,
      range("paint"),
      range("data"),
      of("requests"),
      `${of("kb")} KB`,
      `${of("allRequests")} requests, ${of("allKb")} KB`,
    ),
  );
  console.error(
    `  the picture that showed the data was asked for at ${(of("asked") / 1000).toFixed(1)} s`,
  );
  for (const r of results[0].largest)
    console.error(`  ${Math.round(r.bytes / 1024)} KB  ${new URL(r.url).pathname.slice(0, 90)}`);
}
await browser.close();
