// The panel with many layers and maps: how long its lists, the dashboard and the search
// palette take for an admin on a desktop, and every API call behind them with its time and
// size. Run it with two sizes to see which calls grow.
//
//   node scripts/speed-test/panel.mjs [LAYERS] [MAPS]      (500 layers and 200 maps)
import { chromium, median, openPage } from "./browser.mjs";
import { APP, Api, row } from "./lib.mjs";
import { seedLayers, seedMaps } from "./seed.mjs";

const layerCount = Number(process.argv[2] ?? 500);
const mapCount = Number(process.argv[3] ?? 200);
const RUNS = 5;
const api = await new Api().signIn();
const layers = await seedLayers(api, layerCount);
await seedMaps(api, layers, mapCount);
const stats = await api.call("GET", "/api/stats");
console.log(`${stats.layers} layers and ${stats.maps} maps\n`);

const browser = await chromium.launch();
const { page } = await openPage(browser, { cookies: api.cookies() });
const calls = new Map();
let current = "";
page.on("requestfinished", async (request) => {
  const url = new URL(request.url());
  if (!/^\/(api|pub|ogc)\//.test(url.pathname) || url.pathname.startsWith("/api/auth/")) return;
  const name = `${current}\t${request.method()} ${url.pathname}${url.search}`
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")
    .replace(/speed-(map-)?\d+/g, ":slug");
  const response = await request.response();
  const responseBodySize = (await response?.body().catch(() => undefined))?.length ?? 0;
  const { responseEnd, requestStart } = request.timing();
  const seen = calls.get(name) ?? { ms: [], bytes: 0, n: 0 };
  seen.ms.push(responseEnd - requestStart);
  seen.bytes = Math.max(seen.bytes, responseBodySize);
  seen.n++;
  calls.set(name, seen);
});

/** Opens the page RUNS times, the first with nothing cached, and waits for `ready`. */
async function open(name, path, ready, act) {
  current = name;
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    await page.goto("about:blank");
    const start = Date.now();
    await page.goto(APP + path, { waitUntil: "commit" });
    const after = act ? await act() : start;
    await ready().waitFor({ state: "visible", timeout: 60_000 });
    times.push(Date.now() - after);
    await page.waitForLoadState("networkidle");
  }
  const [first, ...rest] = times;
  console.log(row(name, `${first} ms`, `${median(rest)} ms`));
}

console.log(row("Page", "First visit", "Later visits"));
console.log(row("---", "---", "---"));
await open("Dashboard", "/", () => page.getByRole("link", { name: /Speed/ }).first());
await open("Layers", "/layers", () => page.getByRole("link", { name: /^Speed \d+/ }).first());
await open("Maps", "/maps", () => page.getByRole("link", { name: /Speed map \d+/ }).first());
const wanted = `Speed ${String(Math.ceil(layerCount / 2)).padStart(3, "0")}`;
await open(
  "Search palette, after typing",
  "/layers",
  () => page.getByRole("option", { name: new RegExp(wanted) }).first(),
  async () => {
    await page
      .getByRole("link", { name: /^Speed \d+/ })
      .first()
      .waitFor();
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox").first().fill(wanted);
    return Date.now();
  },
);
await browser.close();

console.log(`\n${row("Page", "Call", "Times", "Middle", "Size, unpacked")}`);
console.log(row("---", "---", "---", "---", "---"));
for (const [name, seen] of calls) {
  const [where, call] = name.split("\t");
  console.log(
    row(
      where,
      `\`${call}\``,
      seen.n / RUNS,
      `${Math.round(median(seen.ms))} ms`,
      `${Math.round(seen.bytes / 1024)} KB`,
    ),
  );
}
