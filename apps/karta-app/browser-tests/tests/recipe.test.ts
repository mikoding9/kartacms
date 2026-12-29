import type { Page } from "@playwright/test";
import { unique } from "../support/api.ts";
import { fields } from "../support/data.ts";
import { expect, expectAccessible, test } from "../support/test.ts";

/** A square of 0.45° with its lower left corner there. */
const square = (x: number, y: number) => ({
  type: "Polygon",
  coordinates: [
    [
      [x, y],
      [x + 0.45, y],
      [x + 0.45, y + 0.45],
      [x, y + 0.45],
      [x, y],
    ],
  ],
});

/** All around the two southern squares of the four. */
const flood = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "River" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [9.9, 49.9],
            [11.6, 49.9],
            [11.6, 50.47],
            [9.9, 50.47],
            [9.9, 49.9],
          ],
        ],
      },
    },
  ],
};

async function choose(page: Page, label: string, option: string): Promise<void> {
  const box = page.getByRole("combobox", { name: label, exact: true });
  await box.click();
  // A long list is searched, and other tests add layers to it.
  if (await box.evaluate((element) => element instanceof HTMLInputElement)) await box.fill(option);
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("make a layer from two others, and again when one has changed", async ({ page, api }) => {
  // It waits for two jobs of the worker, besides the two uploads.
  test.setTimeout(180_000);
  const [source, zones] = await Promise.all([
    api.layer(fields, unique("Fields")),
    api.layer(flood, unique("Zones")),
  ]);
  // Tall: what the panel says about other tests' jobs must not lie on a button.
  await page.setViewportSize({ width: 1280, height: 1600 });
  const sentence = `${source.title} inside ${zones.title}`;

  await test.step("build the recipe", async () => {
    await page.goto("/layers/new?source=recipe");
    await choose(page, "Layer", source.title);
    await page.getByRole("button", { name: /^Select by place/ }).click();
    await choose(page, "Keep the features that are", "completely inside");
    await choose(page, "Compared with", zones.title);
    await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue(sentence);
    // The test asks for the second run itself.
    await page.getByRole("checkbox", { name: "Make it again when a source changes" }).uncheck();
    await expectAccessible(page);
    await page.getByRole("button", { name: "Create layer" }).click();
  });

  const madeFrom = page.getByRole("region", { name: "Made from" });
  await test.step("see it on the layer's page", async () => {
    // The page opens by itself when the job has succeeded.
    await expect(page.getByRole("heading", { level: 1, name: sentence })).toBeVisible({
      timeout: 60_000,
    });
    await expect(madeFrom).toContainText(`${sentence}.`);
    await expect(madeFrom).toContainText("2 features");
    await expect(madeFrom.getByText("Up to date", { exact: true })).toBeVisible();
    await expect(madeFrom.getByRole("link", { name: zones.title })).toBeVisible();
    await expectAccessible(page);
  });

  await test.step("change a source, and make the layer again", async () => {
    await api.call("POST", `/api/layers/${source.id}/items`, {
      geometry: square(11, 50),
      properties: { name: "New Field", kind: "meadow", hectares: 50 },
    });
    await page.reload();
    await expect(madeFrom.getByText("Not up to date", { exact: true })).toBeVisible();
    await madeFrom.getByRole("button", { name: "Run now" }).click();
    await expect(madeFrom.getByText("Up to date", { exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await expect(madeFrom).toContainText("3 features");
  });

  await test.step("the new row is there, and can't be edited", async () => {
    await page
      .getByRole("navigation", { name: "Layer sections" })
      .getByRole("link", { name: "Data" })
      .click();
    const rows = page.getByRole("grid", { name: "Rows" });
    await expect(rows.getByRole("gridcell", { name: "New Field" })).toBeVisible();
    await expect(rows.getByRole("gridcell", { name: "West Field" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add feature" })).toHaveCount(0);
  });
});
