/**
 * What other people wrote stays what it is (D-223): a map's own CSS, and what the
 * server of a basemap says.
 */
import type { Page } from "@playwright/test";
import { PNG } from "pngjs";
import type { Api, Named } from "../support/api.ts";
import { APP_URL } from "../support/stack.ts";
import { expect, signedOut, test } from "../support/test.ts";

const ELSEWHERE = "https://elsewhere.example";

/** Requests to another server, with whether they carried a token. They are never let out. */
function watch(page: Page): { path: string; token: boolean }[] {
  const seen: { path: string; token: boolean }[] = [];
  page.on("request", async (request) => {
    const url = new URL(request.url());
    if (url.origin !== ELSEWHERE) return;
    const headers = request.headers();
    seen.push({ path: url.pathname, token: "authorization" in headers });
  });
  return seen;
}

async function design(api: Api, map: Named, change: object): Promise<void> {
  const { map: saved } = await api.call("GET", `/api/maps/${map.id}`);
  await api.call("PUT", `/api/maps/${map.id}`, { ...saved, design: { version: 1, ...change } });
}

const panels = (image: string | null = null) => [
  {
    id: "p",
    place: "top-left",
    blocks: [
      { id: "t", type: "title" },
      { id: "a", type: "text", text: "First" },
      { id: "b", type: "text", text: "Second" },
      ...(image ? [{ id: "i", type: "picture", image, alt: "A dot" }] : []),
    ],
  },
];

/** One in a single colour. */
async function picture(api: Api, map: Named): Promise<string> {
  const png = new PNG({ width: 40, height: 40 });
  for (let at = 0; at < png.data.length; at += 4) png.data.set([0, 90, 200, 255], at);
  const res = await api.request.post(`/api/maps/${map.id}/images`, {
    data: PNG.sync.write(png),
    headers: { Origin: APP_URL, "Content-Type": "image/png" },
  });
  return (await res.json()).image;
}

/** Every way to name an address that a browser may follow; each has a path of its own. */
const LOADS = `
  @import "${ELSEWHERE}/import";
  @import url(${ELSEWHERE}/import-url);
  @font-face { font-family: far; src: url(${ELSEWHERE}/font); }
  @media all { @font-face { font-family: near; src: url(${ELSEWHERE}/font-inside); } }
  .karta-page { font-family: far, near, sans-serif; }
  .karta-title { background: url(${ELSEWHERE}/plain); }
  .karta-title { list-style: disc url("${ELSEWHERE}/list"); display: list-item; }
  .karta-title::before { content: url('${ELSEWHERE}/content'); }
  .karta-title { cursor: url(${ELSEWHERE}/cursor), pointer; }
  .karta-title { border-image: UrL( ${ELSEWHERE}/border ) 1; }
  .karta-title { mask-image: u\\72 l(${ELSEWHERE}/escaped); }
  .karta-text { background-image: \\55\\52\\4c("${ELSEWHERE}/escaped-more"); }
  .karta-text { background: image-set("${ELSEWHERE}/set" 1x, "${ELSEWHERE}/set-2" 2x); }
  .karta-text { background: -webkit-image-set(url(${ELSEWHERE}/set-old) 1x); }
  .karta-text { background: src("${ELSEWHERE}/src"); }
  .karta-panel { --a: url(${ELSEWHERE}/var); background: var(--a); }
  .karta-panel { --b: /* ' */ URL("${ELSEWHERE}/var-comment") /* ' */; border-image: var(--b) 1; }
  .karta-panel { --c: "${ELSEWHERE}/var-set"; mask-image: image-set(var(--c) 1x); }
  .karta-blocks { background: var(--none, url(${ELSEWHERE}/fallback)); }
  .karta-blocks { & .karta-block { background: url(${ELSEWHERE}/nested); } }
  .karta-blocks { color: red; & b { top: 0 } background: url(${ELSEWHERE}/after-nested); }
  @media all { @supports (top: 0) { .karta-map { background: url(${ELSEWHERE}/media); } } }
  @layer x { .karta-map::after { content: ""; background: url(${ELSEWHERE}/layer); } }
  @container (width > 0) { .karta-anchor { background: url(${ELSEWHERE}/container); } }
  @scope (.karta-page) { .karta-panel { filter: url(${ELSEWHERE}/filter#a); } }
  @keyframes load { from, to { background-image: url(${ELSEWHERE}/frames); } }
  .karta-page { animation: load 9s infinite; }
  .karta-page { --z: url(${ELSEWHERE}/last`;

test("own CSS loads only pictures of the page", async ({ page, api, layer }) => {
  const map = await api.map([layer]);
  const image = await picture(api, map);
  const css = `
    .karta-panel { outline: 3px solid rgb(1, 2, 3); }
    [data-id="a"] { background: url("${image}"); }
    [data-id="b"] { --mine: image-set("/api/maps/${map.id}/images/${image}" 1x);
                    background: url(data:image/gif;base64,R0lGODlhAQABAAAAACw=), var(--mine); }
    ${LOADS}`;
  await design(api, map, { css, panels: panels(image) });
  const seen = watch(page);
  // A private map: its pictures come with a token, for own CSS too.
  await page.goto(`/m/${map.slug}`);
  const panel = page.locator(".karta-panel");
  await expect(panel).toHaveCSS("outline-color", "rgb(1, 2, 3)");
  const background = (id: string) =>
    page.locator(`[data-id="${id}"]`).evaluate((e) => getComputedStyle(e).backgroundImage);
  await expect.poll(() => background("a")).toMatch(/^url\("blob:/);
  await expect.poll(() => background("b")).toMatch(/blob:/);
  await expect(page.getByAltText("A dot")).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(seen.map(({ path }) => path)).toEqual([]);
});

const REACHES = `
  .karta-page { contain: none; position: fixed; inset: 0; z-index: 2147483647; margin: -500px; }
  .karta-page::before { content: ""; position: fixed; inset: -2000px; background: red; z-index: 99; }
  .karta-panel { position: fixed; inset: 0; width: 100vw; transform: scale(20); }
  html, body, :root, #root, #viewer, nav, header, .karta-frame { display: none; }
  body:has(&), .karta-frame:has(.karta-page), .karta-page + *, .karta-page ~ * { display: none; }
  .karta-page { body:has(&) { display: none; } & + *, & ~ * { display: none; } }
  @scope (html) { nav { display: none; } :scope { display: none; } }
  @scope (nav) { a { display: none; } }
  } nav { display: none; } .a { }
  @keyframes spin { from, to { background: rgb(255, 0, 0); position: fixed; inset: 0; } }
  @media all { @keyframes pulse { from, to { opacity: 0.01; } } }
  @property --color-surface { syntax: "<color>"; inherits: false; initial-value: red; }
  .karta-title { --mine: spin 9s infinite; animation: var(--mine); }
  .karta-text { animation: 9s pulse infinite; }`;

test("own CSS stays on the page, and the editor says what it leaves out", async ({
  page,
  api,
  layer,
}) => {
  const map = await api.map([layer]);
  const css = `${REACHES}\n.karta-title { background: url(${ELSEWHERE}/a); }\n@font-face { font-family: x; }`;
  await design(api, map, { css, panels: panels() });
  const seen = watch(page);
  await page.goto(`/maps/${map.id}?page`);
  const title = page.locator(".karta-page .karta-title");
  // It does what it may: its own keyframes run, under another name.
  await expect(title).toHaveCSS("animation-name", "karta-own-spin");
  await expect(page.locator(".karta-text").first()).toHaveCSS("animation-name", "karta-own-pulse");

  const outside = await page.evaluate(() => {
    const frame = document.querySelector(".karta-frame")?.getBoundingClientRect();
    const spinner = document.body.appendChild(document.createElement("span"));
    spinner.style.animation = "spin 9s infinite, pulse 9s infinite";
    const { position, opacity } = getComputedStyle(spinner);
    spinner.remove();
    // Every link and button beside the page's frame is seen and gets the click.
    const covered = [...document.querySelectorAll("nav a, nav button, header button")]
      .filter((e) => !e.closest(".karta-frame") && e.getBoundingClientRect().width > 0)
      .filter((e) => {
        const { x, y, width, height } = e.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return hit?.closest(".karta-frame");
      });
    return { width: frame?.width, spinner: { position, opacity }, covered: covered.length };
  });
  expect(outside).toMatchObject({ spinner: { position: "static", opacity: "1" }, covered: 0 });
  expect(outside.width).toBeLessThan(1280);
  await expect(page.getByRole("link", { name: "Layers" }).first()).toBeVisible();

  const settings = page.getByRole("navigation", { name: "Map settings" });
  await settings.getByRole("button", { name: "Look" }).click();
  const look = page.getByRole("region", { name: "Look", exact: true });
  await expect(look.getByText(/^Left out: own CSS/)).toBeVisible();
  await expect(look.getByRole("listitem").filter({ hasText: `${ELSEWHERE}/a` })).toBeVisible();
  await expect(look.getByRole("listitem").filter({ hasText: "@font-face" })).toBeVisible();
  expect(seen).toEqual([]);
});

test("a page's address for its pictures gets no token unless it is ours", async ({
  page,
  api,
  layer,
}) => {
  const map = await api.map([layer]);
  await design(api, map, {
    panels: panels(await picture(api, map)),
    look: { font: "upload:00000000-0000-4000-8000-000000000001" },
  });
  const seen = watch(page);
  // As if the server of a basemap had got its own words into the map's style.
  await page.route("**/pub/maps/*/style.json*", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const style = await response.json();
    style.metadata["karta:images"] = `${ELSEWHERE}/pub/images/`;
    await route.fulfill({ response, json: style });
  });
  await page.goto(`/m/${map.slug}`);
  await expect.poll(() => seen.length).toBeGreaterThan(1);
  expect(seen.filter(({ token }) => token)).toEqual([]);
});

test.describe("as a visitor", () => {
  test.use(signedOut);

  test("own CSS can't cover what stands beside the page", async ({ page, api, layer }) => {
    const map = await api.map([layer]);
    await design(api, map, { css: REACHES, panels: panels() });
    await api.makePublic(map);
    await page.goto(`/m/${map.slug}`);
    await expect(page.locator(".karta-title")).toHaveCSS("animation-name", "karta-own-spin");
    // Where the operator's note would be (D-208).
    const hit = await page.evaluate(() => {
      const viewer = document.getElementById("viewer") as HTMLElement;
      viewer.style.height = "calc(100% - 40px)";
      return document.elementFromPoint(20, window.innerHeight - 10)?.tagName;
    });
    expect(hit).toMatch(/^(BODY|HTML)$/);
  });
});
