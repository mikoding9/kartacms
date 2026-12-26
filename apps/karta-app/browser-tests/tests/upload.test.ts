import { unique } from "../support/api.ts";
import { fields } from "../support/data.ts";
import { expect, expectAccessible, test } from "../support/test.ts";

test("upload a file and see its layer", async ({ page }) => {
  const name = unique("fields").replace(" ", "");
  // Tall: the tests beside this one load files as the same admin, and what the panel says
  // about those must not lie on the button.
  await page.setViewportSize({ width: 1280, height: 1200 });
  await page.goto("/layers/new?source=upload");
  await page.getByLabel("Choose a file to upload").setInputFiles({
    name: `${name}.geojson`,
    mimeType: "application/geo+json",
    buffer: Buffer.from(JSON.stringify(fields)),
  });
  await expectAccessible(page);
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.getByText("Succeeded").first()).toBeVisible({ timeout: 60_000 });
  await page.goto("/layers");
  await expect(page.getByRole("link", { name: new RegExp(name, "i") }).first()).toBeVisible();
});
