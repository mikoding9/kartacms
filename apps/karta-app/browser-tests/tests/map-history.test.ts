import { expect, expectAccessible, expectColour, shareOf, test } from "../support/test.ts";

test("look at an earlier version of a public map, and restore it", async ({
  page,
  visitor,
  api,
  layer,
}) => {
  // Private itself, and open to visitors through this map only.
  const map = await api.map([layer]);
  await api.makePublic(map);
  await page.goto(`/maps/${map.id}`);

  await page.getByRole("button", { name: `Actions for ${layer.title}` }).click();
  await page.getByRole("menuitem", { name: "Remove from map" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  await page
    .getByRole("navigation", { name: "Map settings" })
    .getByRole("button", { name: "History" })
    .click();
  const versions = page.getByRole("list", { name: "Versions, newest first" }).getByRole("listitem");
  await expect(versions).toHaveCount(2);
  await expect(versions.first()).toContainText("Current");
  await expectAccessible(page);
  const earlier = versions.nth(1);

  // The version as a visitor would see it, in a tab of its own.
  const opened = page.waitForEvent("popup");
  await earlier.getByRole("link", { name: /^View/ }).click();
  const preview = await opened;
  await expect(preview.getByRole("complementary", { name: "Preview" })).toContainText("Version of");
  await expectColour(preview.getByRole("region", { name: `Map: ${map.title}` }));
  await preview.close();

  await visitor.goto(`/m/${map.slug}`);
  const shown = visitor.getByRole("region", { name: `Map: ${map.title}` });
  await expect(shown).toBeVisible();
  expect(await shareOf(shown, "#e0007a")).toBeLessThan(0.001);

  // It would show visitors a private layer, so it asks before anything changes.
  await earlier.getByRole("button", { name: /^Restore/ }).click();
  const dialog = page.getByRole("alertdialog", { name: "Restore this version?" });
  await dialog.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(dialog.getByRole("list", { name: "Private layers" })).toContainText(layer.title);
  const { map: unchanged } = await api.call("GET", `/api/maps/${map.id}`);
  expect(unchanged.layers).toHaveLength(0);

  await dialog.getByRole("button", { name: "Restore and show them" }).click();
  await expect(dialog).toBeHidden();
  await expect(versions).toHaveCount(3);
  await expectColour(page.getByRole("region", { name: `Map: ${map.title}` }));
  await expect(async () => {
    await visitor.reload();
    await expectColour(shown);
  }).toPass({ timeout: 60_000 });
});
