import type { Page } from "@playwright/test";
import { unique } from "../support/api.ts";
import { COLOUR, fields } from "../support/data.ts";
import { expect, expectColour, shareOf, test } from "../support/test.ts";

const OTHER = "#0a8f3c";

test("build a map from two layers, and find it as it was saved", async ({ page, api, layer }) => {
  const other = await api.layer(fields, unique("Other layer"));
  await api.paint(other, OTHER);
  const title = unique("Built map");

  await page.goto("/maps");
  await page.getByRole("button", { name: "New map" }).first().click();
  const naming = page.getByRole("dialog", { name: "New map" });
  await naming.getByLabel("Title").fill(title);
  await naming.getByRole("button", { name: "Create map" }).click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();

  await page.getByRole("button", { name: "Add layers" }).click();
  const picker = page.getByRole("dialog", { name: "Add layers" });
  for (const { title } of [layer, other]) {
    await picker.getByLabel("Search layers").fill(title);
    await picker.getByRole("checkbox", { name: title }).click();
  }
  await picker.getByRole("button", { name: "Add 2 layers" }).click();
  await expect(rows(page)).toHaveCount(2);

  // Both cover the same ground, so the canvas shows whichever is on top.
  const map = page.getByRole("region", { name: `Map: ${title}` });
  await choose(page, layer.title, "Zoom to layer");
  const [first] = await names(page);
  const [top, below] = first === layer.title ? [layer, other] : [other, layer];
  const colourOf = (item: typeof layer) => (item === layer ? COLOUR : OTHER);
  await expectColour(map, colourOf(top));

  await choose(page, top.title, "Move down");
  await expect.poll(() => names(page)).toEqual([below.title, top.title]);
  await expectColour(map, colourOf(below));

  const shown = page.getByRole("button", { name: `Show ${below.title}` });
  await shown.click();
  await expect(shown).toHaveAttribute("aria-pressed", "false");
  await expectColour(map, colourOf(top));
  await expectGone(map, colourOf(below));

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  await page.reload();
  await expect.poll(() => names(page)).toEqual([below.title, top.title]);
  await expect(shown).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: `Show ${top.title}` })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expectColour(map, colourOf(top));
  await expectGone(map, colourOf(below));
});

const rows = (page: Page) =>
  page.getByRole("list", { name: "Map layers, top first" }).getByRole("listitem");

/** The layers' names, top first. */
const names = (page: Page) =>
  rows(page).evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")));

async function choose(page: Page, layer: string, action: string): Promise<void> {
  await page.getByRole("button", { name: `Actions for ${layer}` }).click();
  await page.getByRole("menuitem", { name: action }).click();
}

const expectGone = (map: Parameters<typeof shareOf>[0], colour: string) =>
  expect
    .poll(() => shareOf(map, colour), { message: `${colour} is off the map` })
    .toBeLessThan(0.001);
