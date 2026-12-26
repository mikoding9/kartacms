// What the browser speed tests share: a throttled page, its requests, and a look at the map.
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { APP, playwright, ROOT, setting } from "./lib.mjs";

const { PNG } = createRequire(`${ROOT}apps/karta-app/browser-tests/package.json`)("pngjs");
export const { chromium, devices } = playwright();
const OURS = [APP, setting("KARTA_PUBLIC_STORAGE_URL")];

/**
 * What MapLibre's worker asks for, and the worker's own script: a tile of kartaCMS, or a
 * range of a published layer's file in storage.
 */
const WORKER = (url) =>
  /\/tiles\/(WebMercatorQuad\/)?\d+\/\d+\/\d+/.test(url.pathname) ||
  url.pathname.endsWith(".pmtiles") ||
  /\/assets\/maplibre-gl-worker-[^/]+$/.test(url.pathname);

/** Chrome DevTools' "Slow 4G": 1.6 Mbit/s down, 750 kbit/s up, 150 ms, with DevTools' factors. */
export const SLOW_4G = {
  offline: false,
  latency: 562.5,
  downloadThroughput: (1.6 * 1024 * 1024 * 0.9) / 8,
  uploadThroughput: (750 * 1024 * 0.9) / 8,
};

/**
 * A new page with an empty cache that counts its requests. No request leaves this machine:
 * a basemap from another server is refused, as in the browser tests.
 */
export async function openPage(browser, { device, network, cpu, cookies } = {}) {
  const context = await browser.newContext(device ?? { viewport: { width: 1440, height: 900 } });
  if (cookies) await context.addCookies(cookies);
  await context.route(
    (url) => url.protocol.startsWith("http") && !OURS.includes(url.origin),
    (route) => route.abort(),
  );
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  if (network) await cdp.send("Network.emulateNetworkConditions", network);
  if (cpu) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  const urls = new Map();
  const requests = [];
  // MapLibre reads tiles in a worker, which DevTools' network conditions do not reach and
  // the page's session does not see. So the worker's script and the tiles are slowed and
  // counted here: the same delay and rate, and the size they have when compressed.
  await context.route(WORKER, async (route) => {
    const response = await route.fetch();
    const body = await response.body();
    const bytes = response.headers()["content-encoding"] ? gzipSync(body).length : body.length;
    if (network) await wait(network.latency + (bytes / network.downloadThroughput) * 1000);
    requests.push({ url: route.request().url(), bytes, at: Date.now() });
    await route.fulfill({ response });
  });
  cdp.on("Network.requestWillBeSent", (e) => urls.set(e.requestId, e.request.url));
  cdp.on("Network.loadingFinished", (e) => {
    const url = urls.get(e.requestId) ?? "";
    if (url.startsWith("http")) requests.push({ url, bytes: e.encodedDataLength, at: Date.now() });
  });
  return { context, page, requests };
}

/** How much of what is on the screen there has this colour, from 0 to 1. */
async function shareOf(target, colour) {
  const wanted = [1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16));
  const { data, width, height } = PNG.sync.read(await target.screenshot());
  let hits = 0;
  for (let i = 0; i < data.length; i += 4)
    if (wanted.every((value, channel) => Math.abs(data[i + channel] - value) <= 12)) hits++;
  return hits / (width * height);
}

/**
 * Waits until the map draws the data: `colour` covers more than `atLeast` of it. Gives the
 * moment the first picture that showed it was asked for and the moment it came back: the
 * data was drawn between the two.
 */
export async function untilColour(target, colour, atLeast, seconds = 120) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const asked = Date.now();
    const share = await shareOf(target, colour).catch(() => 0);
    if (share > atLeast) return { asked, seen: Date.now() };
  }
  throw new Error(`The map did not show ${colour} within ${seconds} s`);
}

/** First contentful paint, in ms after the navigation began. */
export const firstPaint = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        new PerformanceObserver((list) => {
          const entry = list.getEntriesByName("first-contentful-paint")[0];
          if (entry) resolve(Math.round(entry.startTime));
        }).observe({ type: "paint", buffered: true });
        setTimeout(() => resolve(null), 20_000);
      }),
  );

export const median = (numbers) => [...numbers].sort((a, b) => a - b)[numbers.length >> 1];
export const kb = (requests) => Math.round(requests.reduce((sum, r) => sum + r.bytes, 0) / 1024);
