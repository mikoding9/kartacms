import { expect, expectAccessible, expectColour, signedOut, test } from "../support/test.ts";

test.use(signedOut);

test("a visitor reads a feature, by a click and by its name", { tag: "@phone" }, async ({
  page,
  api,
  layer,
}) => {
  await api.call("PATCH", `/api/layers/${layer.id}`, {
    searchAttributes: ["name"],
    popupTitle: "name",
    fields: [
      { name: "hectares", label: "Size", format: { suffix: " ha" } },
      { name: "kind", popup: false },
    ],
  });
  const map = await api.map([layer]);
  await api.makePublic(map);
  await page.goto(`/m/${map.slug}`);
  const shown = page.getByRole("region", { name: `Map: ${map.title}` });
  await expectColour(shown);
  const size = page.getByRole("definition").filter({ hasText: / ha$/ });

  // The map opens with all four squares, so East Field is right below its middle.
  const box = await shown.boundingBox();
  if (!box) throw new Error("The map has no size");
  await shown.click({ position: { x: box.width / 2 + 40, y: box.height / 2 + 40 } });
  await expect(size).toHaveText("20 ha");
  await expect(page.getByRole("paragraph").filter({ hasText: "East Field" })).toBeVisible();
  await expect(page.getByRole("term").filter({ hasText: "Size" })).toBeVisible();
  // The author left this one out.
  await expect(page.getByText("meadow")).toHaveCount(0);

  await page.getByRole("combobox", { name: "Search features" }).fill("south");
  const found = page.getByRole("option");
  await expect(found).toHaveCount(1);
  await expect(found).toContainText("South Field");
  await found.click();
  await expect(size).toHaveText("30 ha");
  await expect(page.getByRole("paragraph").filter({ hasText: "South Field" })).toBeVisible();
  await expectColour(shown);
  await expectAccessible(page);
});
