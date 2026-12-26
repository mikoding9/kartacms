import type { Locator, Page } from "@playwright/test";
import { expect, expectColour, test } from "../support/test.ts";

/** Clicks the corners on the map, each given as a share of its width and height. */
async function clickCorners(page: Page, map: Locator, corners: [number, number][]) {
  const box = await map.boundingBox();
  if (!box) throw new Error("The map is not on the page");
  for (const [x, y] of corners)
    await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
}

test("edit a feature, and draw a new one", async ({ page, layer }) => {
  await page.goto(`/layers/${layer.id}/data`);
  const rows = page.getByRole("grid", { name: "Rows" });
  const map = page.getByRole("region", { name: `Map preview of ${layer.slug}` });

  await test.step("change a value", async () => {
    await rows.getByRole("gridcell", { name: "North Field" }).click();
    await page.getByRole("button", { name: "Edit feature 1" }).click();
    const form = page.getByRole("form", { name: "Feature 1" });
    await form.getByRole("textbox", { name: /^name/ }).fill("Orchard");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form).toBeHidden();
    await page.reload();
    await expect(rows.getByRole("row", { name: /1 Orchard forest 10/ })).toBeVisible();
    await expect(rows.getByRole("gridcell", { name: "North Field" })).toHaveCount(0);
  });

  await test.step("find the edit in the feature's history", async () => {
    await rows.getByRole("gridcell", { name: "Orchard" }).click();
    const feature = page.getByRole("region", { name: "Feature 1", exact: true });
    await feature.getByRole("button", { name: "History" }).click();
    const edits = feature.getByRole("list", { name: "Edits of this feature" });
    await expect(edits.getByRole("listitem")).toHaveCount(1);
    await expect(edits).toContainText("North Field → Orchard");
    await feature.getByRole("button", { name: "Close feature" }).click();
  });

  await test.step("draw a feature with the mouse", async () => {
    await page.getByRole("button", { name: "Add feature" }).click();
    await expect(page.getByText("Click to add corners.")).toBeVisible();
    // The camera has come to rest on the layer once its squares are there.
    await expectColour(map);
    await map.scrollIntoViewIfNeeded();
    await clickCorners(page, map, [
      [0.35, 0.3],
      [0.65, 0.3],
      [0.5, 0.6],
    ]);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();
    const form = page.getByRole("form", { name: "New feature" });
    await form.getByRole("textbox", { name: /^name/ }).fill("Pond");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form).toBeHidden();
    await page.reload();
    await rows.getByRole("row", { name: /Pond/ }).click();
    // Its size says that the shape was kept, not only the row.
    await expect(page.getByRole("region", { name: "Feature 5", exact: true })).toContainText(
      /MultiPolygon· [\d,.]+ km²/,
    );
  });
});
