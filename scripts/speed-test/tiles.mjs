// Tiles under load: one layer of 200,704 polygons, live, then cached, then published, read
// by 1, 10, 50 and 200 visitors at once without a pause, each from an address of its own.
//
//   python3 -I scripts/speed-test/data.py /tmp/parcels.geojson 448
//   node scripts/speed-test/tiles.mjs /tmp/parcels.geojson [SECONDS] [MODES] [LEVELS]
//
// SECONDS is the length of each round (15); MODES some of live,cached,published; LEVELS the
// numbers of visitors (1,10,50,200). The requests go to karta-app itself, on the port after
// the public one, with X-Forwarded-For as a proxy in front would set it: so the queue in
// front of the database (D-223) sees many addresses, as it would with real visitors.
// SPEED_ONE_ADDRESS=true sends them all from one address, through Caddy.
// SPEED_MIXED_REPLICAS=1 or 2 uses Caddy and runs admin operations during each round.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { APP, Api, at, row, wait, watch } from "./lib.mjs";
import { mixedWorkload, verifyUpstreams } from "./mixed.mjs";

const [file, secondsText, modesText, levelsText] = process.argv.slice(2);
const seconds = Number(secondsText ?? 15);
const modes = (modesText ?? "live,cached,published").split(",");
const levels = (levelsText ?? "1,10,50,200").split(",").map(Number);
const replicas = process.env.SPEED_MIXED_REPLICAS;
if (replicas !== undefined && !["1", "2"].includes(replicas)) {
  throw new Error("SPEED_MIXED_REPLICAS must be 1 or 2.");
}
if (
  !file ||
  !Number.isFinite(seconds) ||
  seconds <= 0 ||
  levels.some((count) => !Number.isSafeInteger(count) || count < 1) ||
  modes.some((mode) => !["live", "cached", "published"].includes(mode))
) {
  throw new Error("Usage: node scripts/speed-test/tiles.mjs FILE [SECONDS] [MODES] [LEVELS]");
}
const oneAddress = Boolean(replicas) || process.env.SPEED_ONE_ADDRESS === "true";
if (replicas) await verifyUpstreams(Number(replicas));
const direct = APP.replace(/:(\d+)$/, (_, port) => `:${Number(port) + 2}`);
const base = oneAddress ? APP : direct;

const api = await new Api().signIn();
let title = "Speed parcels";
if (replicas) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  title += ` ${hash.digest("hex").slice(0, 12)}`;
}
const { layers } = await api.call("GET", `/api/layers?q=${encodeURIComponent(title)}`);
let layer = layers.find((entry) => entry.title === title);
if (!layer) {
  const sent = await api.upload(file, "application/geo+json");
  console.error(
    `Uploaded in ${sent.uploadSeconds.toFixed(1)} s, loaded in ${sent.ingestSeconds.toFixed(1)} s`,
  );
  const patch = { title, visibility: "public" };
  layer = (await api.call("PATCH", `/api/layers/${sent.layerId}`, patch)).layer;
}
const path = `/api/layers/${layer.id}`;
const mixed = replicas ? await mixedWorkload(api, layer.id) : undefined;
let failedRound = false;

// The memory test's tiles: 400 over the polygons, zoom 8 to 13, the same ones every time.
// And the overview: every tile of zoom 5 to 7 that touches them, 13 tiles with a lot in each.
const column = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const line = (lat, z) =>
  Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);
let seed = 1;
const random = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};
const close = Array.from({ length: 400 }, () => {
  const z = 8 + Math.floor(random() * 6);
  return `${z}/${line(-4.9 + random() * 9.8, z)}/${column(100.1 + random() * 9.8, z)}`;
});
const overview = [];
for (const z of [5, 6, 7])
  for (let y = line(4.99, z); y <= line(-4.99, z); y++)
    for (let x = column(100.01, z); x <= column(109.99, z); x++) overview.push(`${z}/${y}/${x}`);

async function visitors(name, tiles, count) {
  const times = [];
  const answers = {};
  const upstreams = {};
  let overloadWithoutRetry = 0;
  let next = 0;
  let bytes = 0;
  const started = performance.now();
  const end = started + seconds * 1000;
  const visitor = async (n) => {
    const headers = oneAddress ? {} : { "x-forwarded-for": `10.${n >> 8}.${n & 255}.7` };
    while (performance.now() < end) {
      const start = performance.now();
      const tile = tiles[next++ % tiles.length];
      let status;
      try {
        const url = `${base}/ogc/collections/${layer.slug}/tiles/WebMercatorQuad/${tile}`;
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
        const upstream = res.headers.get("X-Karta-Speed-Upstream");
        if (upstream) upstreams[upstream] = (upstreams[upstream] ?? 0) + 1;
        if (res.status === 503 && !res.headers.has("Retry-After")) overloadWithoutRetry++;
        const body = await res.arrayBuffer();
        bytes += body.byteLength;
        status = res.status;
      } catch {
        status = "no answer";
      }
      answers[status] = (answers[status] ?? 0) + 1;
      // A tile without features is 204; both are what a map wants.
      if (status === 200 || status === 204) times.push(performance.now() - start);
    }
  };
  const stop = watch();
  const readers = Promise.all(Array.from({ length: count }, (_, n) => visitor(n)));
  const operations = mixed?.exercise();
  await readers;
  const elapsed = (performance.now() - started) / 1000;
  const [seen, admin] = await Promise.all([stop(), operations]);
  if (mixed) {
    failedRound ||=
      Boolean(admin?.some(({ error }) => error)) ||
      Object.keys(answers).some((status) => !["200", "204", "503"].includes(status)) ||
      overloadWithoutRetry > 0 ||
      times.length === 0;
    console.error(
      JSON.stringify({
        scenario: name,
        visitors: count,
        elapsedSeconds: Number(elapsed.toFixed(2)),
        tileStatuses: answers,
        overloadWithoutRetry,
        upstreams,
        admin,
        peakConnections: seen.connections,
        peakCpuPercent: seen.cpu,
      }),
    );
  }
  times.sort((a, b) => a - b);
  const ms = (part) => (times.length ? `${Math.round(at(times, part))} ms` : "");
  const other = Object.entries(answers)
    .filter(([status]) => status !== "200" && status !== "204")
    .map(([status, n]) => `${n} × ${status}`);
  return row(
    count,
    Math.round(times.length / (mixed ? elapsed : seconds)),
    ms(0.5),
    ms(0.95),
    ms(0.99),
    other.join(", ") || "none",
    times.length ? `${Math.round(bytes / times.length / 1024)} KB` : "",
    `${seen.cpu["karta-app"]}% / ${seen.cpu.postgres}%`,
    `${seen.memory["karta-app"]} / ${seen.memory.postgres} MB`,
    `${seen.connections.busy} of ${seen.connections.open}`,
  );
}

async function rounds(name, tiles, counts = levels) {
  console.log(`\n${name}\n`);
  console.log(
    row(
      "At once",
      "Tiles a second",
      "Half within",
      "95% within",
      "99% within",
      "Failed",
      "A tile, unpacked",
      "Processor: app / PostgreSQL",
      "Memory: app / PostgreSQL",
      "Connections busy",
    ),
  );
  console.log(row(...Array(10).fill("---")));
  for (const count of counts) {
    console.log(await visitors(name, tiles, count));
    await wait(3000);
  }
}

async function mode(wanted, body) {
  if ((await api.call("GET", path)).layer.mode === wanted) return;
  if (wanted === "published") {
    const start = Date.now();
    await api.job((await api.call("POST", `${path}/publish`, { maxZoom: 14 })).job.id);
    console.error(`Published to zoom 14 in ${((Date.now() - start) / 1000).toFixed(0)} s`);
  } else await api.call("PATCH", path, body);
  // The tile path learns of it through NOTIFY.
  await wait(2000);
}

console.log(
  `${seconds} s a round, ${oneAddress ? "one address, through Caddy" : "an address each, to karta-app itself"}` +
    (replicas ? `, with admin operations and ${replicas} replica(s)` : ""),
);
if (modes.includes("live")) {
  await mode("live", { mode: "live" });
  await rounds("Live, zoom 8 to 13", close);
  await rounds("Live, the overview (zoom 5 to 7)", overview);
}
if (modes.includes("cached")) {
  await mode("cached", { mode: "cached" });
  if (mixed) await api.call("POST", `${path}/refresh`);
  await rounds(
    "Cached, the first time (zoom 8 to 13 and the overview)",
    [...close, ...overview],
    [10],
  );
  await rounds("Cached, zoom 8 to 13", close);
  await rounds("Cached, the overview", overview, [50]);
}
if (modes.includes("published")) {
  await mode("published");
  await rounds("Published, zoom 8 to 13", close);
  await rounds("Published, the overview", overview, [50]);
}

if (failedRound) process.exitCode = 1;
