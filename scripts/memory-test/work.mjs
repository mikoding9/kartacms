// The memory test's work (run.sh starts it): uploads, tiles, publishing, a large raster and an
// export, through the public URL. Prints one line per step, with the memory used during it.
import { execFileSync } from "node:child_process";
import { openAsBlob, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const [envFile, dataDir] = process.argv.slice(2);
const app = "http://app.localhost";
const settings = readFileSync(envFile, "utf8");
const setting = (key) => settings.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];

let cookie = "";
async function call(method, path, body) {
  const headers = { Origin: app, cookie };
  if (body) headers["content-type"] = "application/json";
  const res = await fetch(app + path, { method, headers, body: body && JSON.stringify(body) });
  const text = await res.text();
  cookie ||= res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/** Tries again while the server is starting or was stopped for memory. */
async function patiently(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i === 19) throw err;
      await wait(3000);
    }
  }
}

const samples = () =>
  execFileSync("docker", ["logs", "karta-mem-watch"], { encoding: "utf8", maxBuffer: 1e8 })
    .trim()
    .split("\n")
    .map((line) => line.split(" ").map(Number));

async function step(name, fn) {
  const start = Date.now();
  let result;
  try {
    result = await fn();
  } catch (err) {
    result = `FAILED: ${err.message}`;
  }
  const end = Date.now();
  await wait(600);
  const rows = samples().filter(
    ([t]) => t >= Math.floor(start / 1000) && t <= Math.ceil(end / 1000),
  );
  const mb = (bytes) => Math.round(bytes / 1048576);
  // Without the page cache, which the kernel gives back when memory is needed.
  const used = rows.map(([, current, cache]) => current - cache);
  const killed = (rows.at(-1)?.[4] ?? 0) - (rows[0]?.[4] ?? 0);
  console.log(
    `${name}: ${((end - start) / 1000).toFixed(1)} s | used ${mb(Math.min(...used))} to ` +
      `${mb(Math.max(...used))} MB | swap up to ${mb(Math.max(...rows.map((r) => r[3])))} MB | ` +
      `killed ${killed} | ${result ?? "ok"}`,
  );
}

async function job(id) {
  for (let i = 0; i < 600; i++) {
    await wait(1000);
    const found = await call("GET", `/api/jobs/${id}`).catch(() => null);
    const { status, error } = found?.job ?? {};
    if (status === "succeeded" || status === "cancelled") return status;
    if (status === "failed") return `FAILED: ${JSON.stringify(error)}`;
  }
  return "FAILED: no end after 10 minutes";
}

async function put(url, body, headers) {
  const res = await fetch(url, { method: "PUT", body, headers });
  if (!res.ok) throw new Error(`upload: ${res.status}`);
  return res.headers.get("etag");
}

async function upload(filename, contentType) {
  const path = join(dataDir, filename);
  const { size } = statSync(path);
  const blob = await openAsBlob(path);
  const sent = await call("POST", "/api/uploads", { filename, size, contentType, teamId: null });
  const url = `/api/uploads/${sent.upload.id}`;
  let done = {};
  if (sent.method === "single") {
    await put(sent.url, blob, sent.headers);
  } else {
    const parts = [];
    for (let n = 1; n <= sent.partCount; n++) {
      const signed = await call("POST", `${url}/parts`, { partNumbers: [n] });
      const piece = blob.slice((n - 1) * sent.partSize, Math.min(size, n * sent.partSize));
      parts.push({ partNumber: n, etag: await put(signed.parts[0].url, piece) });
    }
    done = { parts };
  }
  return job((await call("POST", `${url}/complete`, done)).job.id);
}

// 400 tiles over the polygons, zoom 8 to 13, the same ones every time.
const column = (lon) => (lon + 180) / 360;
const row = (lat) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;
let seed = 1;
const random = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};
const tiles = Array.from({ length: 400 }, () => {
  const z = 8 + Math.floor(random() * 6);
  const y = Math.floor(row(-4.9 + random() * 9.8) * 2 ** z);
  const x = Math.floor(column(100.1 + random() * 9.8) * 2 ** z);
  return `${z}/${y}/${x}`;
});

async function visitors(slug, seconds, count = 8) {
  const times = [];
  let next = 0;
  let failed = 0;
  const end = Date.now() + seconds * 1000;
  const visitor = async () => {
    while (Date.now() < end) {
      const start = performance.now();
      const tile = tiles[next++ % tiles.length];
      try {
        const res = await fetch(`${app}/ogc/collections/${slug}/tiles/WebMercatorQuad/${tile}`);
        const bytes = (await res.arrayBuffer()).byteLength;
        if (!res.ok || !bytes) failed++;
      } catch {
        failed++;
      }
      times.push(performance.now() - start);
    }
  };
  await Promise.all(Array.from({ length: count }, visitor));
  times.sort((a, b) => a - b);
  const at = (part) => Math.round(times[Math.floor(times.length * part)]);
  return (
    `${Math.round(times.length / seconds)} tiles a second, half within ${at(0.5)} ms, ` +
    `95% within ${at(0.95)} ms, ${failed} failed`
  );
}

await step("Idle after the start", () => wait(25000));
await patiently(() =>
  call("POST", "/api/auth/sign-in/email", {
    email: setting("KARTA_ADMIN_EMAIL"),
    password: setting("KARTA_ADMIN_PASSWORD"),
  }),
);
await step("Load 200,704 polygons", () => upload("parcels.geojson", "application/geo+json"));
const layer = (await patiently(() => call("GET", "/api/layers"))).layers[0];
if (!layer) {
  console.log("No layer was made, so the other steps are skipped");
  process.exit(1);
}
const path = `/api/layers/${layer.id}`;
await call("PATCH", path, { visibility: "public" });
await wait(1000);
await step("Live tiles", () => visitors(layer.slug, 20));
await call("PATCH", path, { mode: "cached" });
await wait(1500);
await step("Cached tiles, first round", () => visitors(layer.slug, 10));
await step("Cached tiles, again", () => visitors(layer.slug, 15));
await step("Publish the layer", async () =>
  job((await call("POST", `${path}/publish`, { maxZoom: 14 })).job.id),
);
await wait(1500);
// If publishing failed, the layer is still cached and these are cached tiles.
await step("Published tiles", () => visitors(layer.slug, 15));
await step("Load a 100-megapixel photo, with visitors", async () =>
  (await Promise.all([upload("photo.tif", "image/tiff"), visitors(layer.slug, 20, 4)])).join("; "),
);
await step("Export to GeoPackage", async () => {
  const { export: made } = await call("POST", `${path}/exports`, { format: "gpkg" });
  for (let i = 0; i < 300; i++) {
    await wait(1000);
    const { status } = (await call("GET", `/api/exports/${made.id}`)).export;
    if (!["queued", "running", "pending"].includes(status)) return status;
  }
  return "FAILED: no end after 5 minutes";
});
await step("Idle at the end", () => wait(20000));
