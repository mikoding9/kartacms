import { expect, expectAccessible, expectColour, signedOut, test } from "../support/test.ts";

test.use(signedOut);

test("a visitor opens a public map", { tag: "@phone" }, async ({ page, api, layer }) => {
  const map = await api.map([layer]);
  await api.makePublic(map);
  await page.goto(`/m/${map.slug}`);
  const shown = page.getByRole("region", { name: `Map: ${map.title}` });
  await expect(shown).toBeVisible();
  await expectColour(shown);
  await expectAccessible(page);
});

test("a private map stays closed to a visitor", async ({ page, api, layer }) => {
  const map = await api.map([layer]);
  await page.goto(`/m/${map.slug}`);
  await expect(page.getByText(layer.title)).toHaveCount(0);
  await expect(page.locator("canvas")).toHaveCount(0);
});
