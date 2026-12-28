import type { Locator } from "@playwright/test";
import type { Api, Named } from "../support/api.ts";
import { COLOUR } from "../support/data.ts";
import {
  expect,
  expectAccessible,
  expectColour,
  shareOf,
  signedOut,
  test,
} from "../support/test.ts";

test.use(signedOut);

const FOREST = COLOUR;
const MEADOW = "#0a5fd0";

/** Each kind of field gets a colour of its own, to see which are drawn. */
async function paintKinds(api: Api, layer: Named): Promise<void> {
  const { styles } = await api.call("GET", `/api/layers/${layer.id}/styles`);
  const colour = ["match", ["get", "kind"], "forest", FOREST, MEADOW];
  await api.call("PATCH", `/api/layers/${layer.id}/styles/${styles[0].id}`, {
    spec: {
      layers: [
        { id: "fill", type: "fill", paint: { "fill-color": colour, "fill-antialias": false } },
      ],
    },
  });
}

/** Beside the map, not over it: the chart has the map's colours. */
const panel = (layer: string, link: string) => ({
  id: "numbers",
  name: "Numbers",
  place: "dock-left",
  blocks: [
    { id: "count", type: "number", layer, rows: "all", text: "{value} fields" },
    { id: "kinds", type: "chart", form: "bars", field: "kind", layer, rows: "all" },
    { id: "choose", type: "filter", form: "values", field: "kind", layer, heading: "Choose" },
    {
      id: "only",
      type: "button",
      label: "Only the forest",
      action: { type: "link", href: link, newTab: false },
    },
  ],
});

async function expectNoColour(map: Locator, colour: string): Promise<void> {
  await expect
    .poll(() => shareOf(map, colour), { message: `the map no longer shows ${colour}` })
    .toBeLessThan(0.0005);
}

test("a visitor filters a map on its page", { tag: "@phone" }, async ({ page, api, layer }) => {
  await paintKinds(api, layer);
  const made = await api.map([layer]);
  const { map } = await api.call("GET", `/api/maps/${made.id}`);
  const link = `/m/${map.slug}#filter=${encodeURIComponent('{"choose":{"in":["forest"]}}')}`;
  await api.call("PUT", `/api/maps/${map.id}`, {
    ...map,
    design: { version: 1, panels: [panel(layer.id, link)] },
  });
  await api.makePublic(map);

  await page.goto(`/m/${map.slug}`);
  const shown = page.getByRole("region", { name: `Map: ${map.title}` });
  const forest = page.getByRole("checkbox", { name: /^forest/ });
  // In the chart, whose bars are buttons.
  const meadows = page.getByRole("button", { name: /^meadow/ });
  await expect(page.getByText("4 fields")).toBeVisible();
  await expect(meadows).toHaveText(/2$/);
  await expectColour(shown, FOREST);
  await expectColour(shown, MEADOW);

  const expectFiltered = async () => {
    await expect(page.getByText("2 fields")).toBeVisible();
    await expect(forest).toBeChecked();
    await expect(meadows).toHaveCount(0);
    await expectColour(shown, FOREST);
    await expectNoColour(shown, MEADOW);
  };
  await forest.check();
  await expectFiltered();
  await expect(page).toHaveURL(/#filter=.*forest/);
  await expectAccessible(page);

  await page.reload();
  await expectFiltered();

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByText("4 fields")).toBeVisible();
  await expectColour(shown, MEADOW);
  await expect(page).not.toHaveURL(/filter=/);

  // A link to this same map, and the way back from it.
  await page.getByRole("link", { name: "Only the forest" }).click();
  await expectFiltered();
  await page.goBack();
  await expect(page.getByText("4 fields")).toBeVisible();
  await expect(forest).not.toBeChecked();
  await expectColour(shown, MEADOW);
});
