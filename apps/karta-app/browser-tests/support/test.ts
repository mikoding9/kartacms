import AxeBuilder from "@axe-core/playwright";
import {
  type BrowserContext,
  test as base,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { PNG } from "pngjs";
import { Api, type Named } from "./api.ts";
import { COLOUR, fields } from "./data.ts";
import { ADMIN_STATE, APP_URL, STORAGE_URL } from "./stack.ts";

export { expect };

interface Fixtures {
  /** The API as the admin, also in a test whose page is signed out. */
  api: Api;
  /** A layer of four squares in COLOUR. */
  layer: Named;
  /** A page of someone who never signed in, beside the admin's `page`. */
  visitor: Page;
}

/** For a test file or a describe block: the page belongs to nobody. */
export const signedOut = { storageState: { cookies: [], origins: [] } };

/**
 * No test reads another server, such as a basemap's: each must pass without a network.
 * A context that a test opens itself needs this too.
 */
export async function onlyOurs(context: BrowserContext): Promise<void> {
  const own = [APP_URL, STORAGE_URL];
  await context.route(
    (url) => url.protocol.startsWith("http") && !own.includes(url.origin),
    (route) => route.abort(),
  );
}

export const test = base.extend<Fixtures>({
  context: async ({ context }, use) => {
    await onlyOurs(context);
    await use(context);
  },
  api: async ({ playwright }, use) => {
    const request = await playwright.request.newContext({
      baseURL: APP_URL,
      storageState: ADMIN_STATE,
    });
    await use(new Api(request));
    await request.dispose();
  },
  layer: async ({ api }, use) => {
    const layer = await api.layer(fields);
    await api.paint(layer, COLOUR);
    await use(layer);
  },
  visitor: async ({ browser }, use) => {
    const context = await browser.newContext(signedOut);
    await onlyOurs(context);
    await use(await context.newPage());
    await context.close();
  },
});

/** How much of what is on the screen there has this colour, from 0 to 1. */
export async function shareOf(target: Locator, colour: string): Promise<number> {
  const wanted = [1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16));
  const { data, width, height } = PNG.sync.read(await target.screenshot());
  let hits = 0;
  for (let i = 0; i < data.length; i += 4)
    // Browsers differ by a little in how they turn a colour into pixels.
    if (wanted.every((value, channel) => Math.abs((data[i + channel] ?? 0) - value) <= 12)) hits++;
  return hits / (width * height);
}

/** The map draws the data: the colour covers more than this share of it. */
export async function expectColour(map: Locator, colour = COLOUR, atLeast = 0.02): Promise<void> {
  await expect
    .poll(() => shareOf(map, colour), { message: `the map shows ${colour}`, timeout: 30_000 })
    .toBeGreaterThan(atLeast);
}

const NOTIFICATIONS = '[role="region"][aria-label="Notifications"]';

/** The notifications neither fade in nor out: one half there has too little contrast. */
async function notificationsStill(page: Page): Promise<void> {
  await page.locator(NOTIFICATIONS).evaluateAll(async (regions) => {
    const moving = () =>
      regions.some(
        (region) =>
          region.querySelector("[data-starting-style], [data-ending-style]") !== null ||
          region.getAnimations({ subtree: true }).length > 0,
      );
    while (moving()) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

/**
 * Nothing on the page breaks WCAG 2.1 A or AA, as far as axe can tell. One thing is left
 * out: Base UI's focus guards, which are nameless buttons in WebKit on purpose, for
 * VoiceOver. The notifications are in, also those of a test beside this one, since all
 * share the admin. One of those may come while axe looks, and be found fading in: so
 * too little contrast in a notification counts only when it is found three times.
 */
export async function expectAccessible(page: Page): Promise<void> {
  let found: string[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    await notificationsStill(page);
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .exclude("[data-base-ui-focus-guard]")
      .analyze();
    found = violations.map(
      (v) => `${v.id}: ${v.help}\n  ${v.nodes.map((n) => n.target.join(" ")).join("\n  ")}`,
    );
    const fading =
      violations.length > 0 &&
      violations.every((v) => v.id === "color-contrast") &&
      (await page.locator(NOTIFICATIONS).evaluateAll(
        (regions, targets) =>
          targets.every((target) => {
            const node = document.querySelector(target);
            return node === null || regions.some((region) => region.contains(node));
          }),
        violations.flatMap((v) => v.nodes.map((n) => String(n.target[0]))),
      ));
    if (!fading) break;
  }
  expect(found, found.join("\n")).toEqual([]);
}
