import { unique } from "../support/api.ts";
import { COLOUR } from "../support/data.ts";
import { expect, expectAccessible, expectColour, shareOf, test } from "../support/test.ts";

test("the preview follows changes that are not saved", async ({ page, api, layer }) => {
  const map = await api.map([layer]);
  await page.goto(`/maps/${map.id}`);
  const opened = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = await opened;
  const note = preview.getByRole("complementary", { name: "Preview" });
  await expect(note).toContainText("As saved");
  const shown = preview.getByRole("region", { name: `Map: ${map.title}` });
  await expectColour(shown);

  await page.getByRole("button", { name: `Show ${layer.title}` }).click();
  await expect(note).toContainText("Not saved yet");
  // To see it, as a person would: Firefox pictures a map in a tab behind another as it was.
  await preview.bringToFront();
  await expect
    .poll(() => shareOf(shown, COLOUR), { message: "the preview hides the layer" })
    .toBeLessThan(0.001);

  await page.bringToFront();
  const title = unique("Renamed map");
  await page
    .getByRole("navigation", { name: "Map settings" })
    .getByRole("button", { name: "Metadata" })
    .click();
  await page
    .getByRole("region", { name: "Metadata", exact: true })
    .getByLabel("Title", { exact: true })
    .fill(title);
  await expect(preview.getByRole("heading", { name: title })).toBeVisible();
  await expectAccessible(preview);

  // Nothing of it was saved.
  const { map: saved } = await api.call("GET", `/api/maps/${map.id}`);
  expect(saved.title).toBe(map.title);
});
