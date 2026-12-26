import { fields } from "../support/data.ts";
import { expect, expectColour, shareOf, test } from "../support/test.ts";

const NEW_COLOUR = "#00a03c";

test("change a layer's colour in the style editor", async ({ page, api }) => {
  // Not the painted `layer`: a style made of JSON has no colour field in the editor.
  const layer = await api.layer(fields);
  await page.goto(`/layers/${layer.id}/styles`);
  const map = page.getByRole("region", { name: `Map preview of ${layer.slug}` });
  const save = page.getByRole("button", { name: "Save style" });
  const colour = page.getByRole("textbox", { name: "Fill colour", exact: true });
  await expect(colour).not.toHaveValue(NEW_COLOUR);
  await expect(save).toBeDisabled();

  await colour.fill(NEW_COLOUR);
  // The starting style lets the basemap through, so the pixels would not have the colour itself.
  await page.getByLabel("Opacity (0 to 1)").first().fill("1");
  await expectColour(map, NEW_COLOUR);
  await save.click();
  await expect(page.getByText("Saved. Maps using this style")).toBeVisible();
  await expect(save).toBeDisabled();

  await page
    .getByRole("navigation", { name: "Layer sections" })
    .getByRole("link", { name: "Overview" })
    .click();
  await expect(page).toHaveURL(`/layers/${layer.id}`);
  await page.reload();
  await expectColour(map, NEW_COLOUR);
  expect(await shareOf(map, NEW_COLOUR)).toBeGreaterThan(0.1);
});
