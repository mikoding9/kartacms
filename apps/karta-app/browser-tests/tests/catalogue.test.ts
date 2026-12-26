import { unique } from "../support/api.ts";
import { expect, expectAccessible, expectColour, signedOut, test } from "../support/test.ts";

test.use(signedOut);

test("a visitor finds a map in the catalogue", { tag: "@phone" }, async ({ page, api, layer }) => {
  // For the whole instance, and other tests may be on it: it stays on.
  await api.call("PATCH", "/api/settings/catalogue", { enabled: true });
  // What an admin makes public is listed at once.
  await api.call("PATCH", `/api/layers/${layer.id}`, { visibility: "public" });
  const map = await api.map([layer], unique("Atlas"));
  await api.makePublic(map);

  await page.goto("/explore");
  const mapLink = page.getByRole("link", { name: map.title });
  const layerLink = page.getByRole("link", { name: layer.title });
  await expect(mapLink).toBeVisible();
  await expect(layerLink).toBeVisible();

  await page.getByRole("searchbox", { name: "Search maps and layers" }).fill(map.title);
  await expect(page.getByText("1 result", { exact: true })).toBeVisible();
  await expect(layerLink).toHaveCount(0);
  await expectAccessible(page);

  await mapLink.click();
  await expect(page).toHaveURL(`/m/${map.slug}`);
  await expectColour(page.getByRole("region", { name: `Map: ${map.title}` }));
});
