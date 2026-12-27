// Admin and worker operations that run while the tile benchmark sends traffic.
import { APP, Api, ROOT, wait } from "./lib.mjs";

const upstreamHeader = "X-Karta-Speed-Upstream";
const requestTimeoutMs = 30_000;
const publishTimeoutMs = 180_000;

export async function verifyUpstreams(expected) {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(APP).hostname)) {
    throw new Error("Run mixed load against the throwaway localhost speed-test stack.");
  }
  const upstreams = new Set();
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await fetch(`${APP}/api/health`, {
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    await response.text();
    const upstream = response.headers.get(upstreamHeader);
    if (!response.ok || !upstream) {
      throw new Error("Run scripts/speed-test/stack.sh up before running mixed load.");
    }
    upstreams.add(upstream);
    await wait(100);
  }
  if (upstreams.size !== expected) {
    throw new Error(`Expected ${expected} Caddy upstream(s), reached ${upstreams.size}.`);
  }
  console.error(
    `Caddy reached ${upstreams.size} app replica(s): ${[...upstreams].sort().join(", ")}`,
  );
}

async function measure(operation, run) {
  const started = performance.now();
  try {
    const details = await run();
    return { operation, ms: Math.round(performance.now() - started), ...details };
  } catch (error) {
    return { operation, ms: Math.round(performance.now() - started), error: error.message };
  }
}

async function publish(api, layerId) {
  const { job } = await api.call("POST", `/api/layers/${layerId}/publish`, { maxZoom: 8 });
  const statuses = new Set([job.status]);
  const deadline = performance.now() + publishTimeoutMs;
  while (performance.now() < deadline) {
    const { job: current } = await api.call("GET", `/api/jobs/${job.id}`);
    statuses.add(current.status);
    if (current.status === "succeeded") return { statuses: [...statuses] };
    if (current.status === "failed" || current.status === "cancelled") {
      throw new Error(`Publish job ${job.id} ${current.status}.`);
    }
    await wait(500);
  }
  throw new Error(`Publish job ${job.id} did not finish in ${publishTimeoutMs / 1000} s.`);
}

export async function mixedWorkload(api, tileLayerId) {
  const admin = new Api(requestTimeoutMs);
  admin.cookie = api.cookie;
  const mapTitle = `Speed test admin map ${tileLayerId.slice(0, 8)}`;
  const publicationTitle = "Speed test publication layer";
  const { layers } = await admin.call(
    "GET",
    `/api/layers?q=${encodeURIComponent(publicationTitle)}`,
  );
  let publicationId = layers.find((layer) => layer.title === publicationTitle)?.id;
  if (!publicationId) {
    const { layerId } = await admin.upload(
      `${ROOT}apps/karta-worker/tests/fixtures/points.geojson`,
      "application/geo+json",
    );
    await admin.call("PATCH", `/api/layers/${layerId}`, { title: publicationTitle });
    publicationId = layerId;
  }

  const { maps } = await admin.call("GET", `/api/maps?q=${encodeURIComponent(mapTitle)}`);
  const map =
    maps.find((entry) => entry.title === mapTitle) ??
    (await admin.call("POST", "/api/maps", { title: mapTitle, layerIds: [tileLayerId] })).map;
  const mapPath = `/api/maps/${map.id}`;
  let nextSignIn = 0;

  return {
    async exercise() {
      const operations = [
        measure("map-save", async () => {
          const { map } = await admin.call("GET", mapPath);
          const description = map.description === "Speed test A" ? "Speed test B" : "Speed test A";
          await admin.call("PUT", mapPath, { ...map, description });
        }),
        measure("publish-job", () => publish(admin, publicationId)),
      ];
      // Leave room in the existing sign-in budget even for many short rounds.
      if (performance.now() >= nextSignIn) {
        nextSignIn = performance.now() + 8_000;
        operations.push(
          measure("sign-in", async () => {
            await new Api(requestTimeoutMs).signIn();
          }),
        );
      }
      return Promise.all(operations);
    },
  };
}
