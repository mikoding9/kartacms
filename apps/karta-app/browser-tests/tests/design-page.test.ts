import { unique } from "../support/api.ts";
import { expect, expectAccessible, expectColour, test } from "../support/test.ts";

test("design a map's page, and see it as a visitor", { tag: "@phone" }, async ({
  page,
  visitor,
  api,
  layer,
}) => {
  const map = await api.map([layer]);
  await api.makePublic(map);
  const words = unique("Read about the fields");

  await page.goto(`/maps/${map.id}`);
  await page
    .getByRole("navigation", { name: "Map settings" })
    .getByRole("button", { name: "Layout" })
    .click();
  const layout = page.getByRole("region", { name: "Layout", exact: true });
  await layout.getByRole("button", { name: /^Story/ }).click();
  await layout.getByRole("button", { name: /A second part/ }).click();
  const text = layout.getByRole("textbox", { name: "Text", exact: true });
  await expect(text).toHaveValue(/Tell more here/);
  await text.fill(words);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(text).toHaveValue(/Tell more here/);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(text).toHaveValue(words);

  // The block's id is shown, and can be named for own CSS and links (D-230).
  const id = layout.getByRole("textbox", { name: "Id", exact: true });
  await expect(id).toHaveValue(/^b-/);
  await id.fill("second-part");
  await id.press("Enter");
  await expect(id).toHaveValue("second-part");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  await visitor.goto(`/m/${map.slug}`);
  await expect(visitor.getByText(words)).toBeVisible();
  await expect(visitor.locator('[data-id="second-part"]')).toContainText(words);
  await expect(visitor.getByRole("heading", { name: map.title })).toBeVisible();
  await expect(visitor.getByText("Tell more here")).toHaveCount(0);
  await expectColour(visitor.getByRole("region", { name: `Map: ${map.title}` }));
  await expectAccessible(visitor);
});
