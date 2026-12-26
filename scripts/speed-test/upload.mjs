// An upload of 1 GB: sent as the panel sends it (straight to storage, in parts, four at a
// time), loaded by the worker, and then the layer's first tiles. Watches the memory of the
// worker, whose limit is 3 GB, and of the others.
//
//   python3 -I scripts/speed-test/data.py /tmp/parcels_1gb.geojson 1590
//   node scripts/speed-test/upload.mjs /tmp/parcels_1gb.geojson [publish]
//
// With `publish`, the layer is then published to zoom 14 and its first tiles read again.
import { statSync } from "node:fs";
import { Api, row, sql, wait, watch } from "./lib.mjs";

const [file, then] = process.argv.slice(2);
const api = await new Api().signIn();
const TITLE = "Speed 1 GB";

function memory(seen) {
  console.log(`\n${row("Most memory used", "MB")}`);
  console.log(row("---", "---"));
  for (const [service, most] of Object.entries(seen.memory)) console.log(row(service, most));
}

let layer = (await api.call("GET", `/api/layers?q=${encodeURIComponent(TITLE)}`)).layers[0];
if (!layer) {
  const mb = Math.round(statSync(file).size / 1048576);
  const stop = watch();
  const sent = await api.upload(file, "application/geo+json");
  const seen = await stop();
  const patch = { title: TITLE, visibility: "public" };
  layer = (await api.call("PATCH", `/api/layers/${sent.layerId}`, patch)).layer;
  const table = `"${layer.sourceSchema}"."${layer.sourceTable}"`;
  const rows = Number(sql(`SELECT count(*) FROM ${table}`)).toLocaleString("en");
  const size = sql(`SELECT pg_size_pretty(pg_total_relation_size('${table}'))`);
  console.log(`${mb} MB, ${rows} features, ${size} in PostgreSQL\n`);
  console.log(row("Step", "Time"));
  console.log(row("---", "---"));
  console.log(row(`Upload, in ${sent.parts} parts`, `${sent.uploadSeconds.toFixed(0)} s`));
  console.log(row("Load into a layer", `${sent.ingestSeconds.toFixed(0)} s`));
  memory(seen);
  await wait(2000);
}

// The first tiles: what the map asks for when the layer opens, fitted to a phone's and a
// desktop's screen, then closer. Each tile once, as the first visitor gets it.
const [west, south, east, north] = layer.extent;
const column = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const line = (lat, z) =>
  Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);
const [lon, lat] = [(west + east) / 2, (south + north) / 2];
async function firstTiles(name) {
  console.log(`\n${name}\n`);
  console.log(
    row("Zoom", "Tiles", "Slowest", "All of them, 6 at a time", "Largest, unpacked", "Failed"),
  );
  console.log(row("---", "---", "---", "---", "---", "---"));
  for (const z of [5, 6, 8, 10, 12, 14]) await zoom(z);
}
async function zoom(z) {
  // Zoom 5 and 6 show the whole layer; from zoom 8, a screen of 3 by 3 tiles at its middle.
  const tiles = [];
  if (z <= 6) {
    for (let y = line(north, z); y <= line(south, z); y++)
      for (let x = column(west, z); x <= column(east, z); x++) tiles.push(`${z}/${y}/${x}`);
  } else {
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++)
        tiles.push(`${z}/${line(lat, z) + dy}/${column(lon, z) + dx}`);
  }
  const times = [];
  let largest = 0;
  let failed = 0;
  let next = 0;
  const start = performance.now();
  const one = async () => {
    while (next < tiles.length) {
      const tile = tiles[next++];
      const began = performance.now();
      const { res, text } = await new Api().raw(
        "GET",
        `/ogc/collections/${layer.slug}/tiles/WebMercatorQuad/${tile}`,
      );
      if (!res.ok) failed++;
      else largest = Math.max(largest, Number(res.headers.get("content-length")) || text.length);
      times.push(performance.now() - began);
    }
  };
  await Promise.all(Array.from({ length: 6 }, one));
  const all = performance.now() - start;
  const s = (ms) => `${(ms / 1000).toFixed(2)} s`;
  console.log(
    row(
      z,
      tiles.length,
      s(Math.max(...times)),
      s(all),
      `${Math.round(largest / 1024)} KB`,
      failed || "none",
    ),
  );
}

if ((await api.call("GET", `/api/layers/${layer.id}`)).layer.mode === "live")
  await firstTiles("The first tiles, live");
if (then === "publish") {
  const stop = watch();
  const start = Date.now();
  const { job } = await api.call("POST", `/api/layers/${layer.id}/publish`, { maxZoom: 14 });
  await api.job(job.id, 120);
  console.log(`\nPublished to zoom 14 in ${((Date.now() - start) / 1000).toFixed(0)} s`);
  memory(await stop());
  await wait(2000);
  await firstTiles("The first tiles, published");
}
