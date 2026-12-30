import { unique } from "../support/api.ts";
import { fields } from "../support/data.ts";
import { expect, expectAccessible, test } from "../support/test.ts";

test("upload data from the map editor, and come back to the map with it", async ({
  page,
  layer,
}) => {
  await page.setViewportSize({ width: 1280, height: 1200 });
  const title = unique("Worked on");
  await page.goto("/maps");
  await page.getByRole("button", { name: "New map" }).first().click();
  const naming = page.getByRole("dialog", { name: "New map" });
  await naming.getByLabel("Title").fill(title);
  await naming.getByRole("button", { name: "Create map" }).click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const editor = page.url();
  const rows = page.getByRole("list", { name: "Map layers, top first" }).locator("> li");
  const maps = page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Maps", exact: true });
  const picker = page.getByRole("dialog", { name: "Add layers" });

  // A change that isn't saved waits while the person is elsewhere.
  await page.getByRole("button", { name: "Add layers" }).click();
  await picker.getByLabel("Search layers").fill(layer.title);
  await picker.getByRole("checkbox", { name: layer.title }).click();
  const kept = page.waitForResponse(
    (answer) => answer.request().method() === "PUT" && answer.url().endsWith("/draft"),
  );
  await picker.getByRole("button", { name: "Add 1 layer" }).click();
  await kept;
  await page.goto("/layers");
  await maps.click();
  await expect(page).toHaveURL(editor);
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);

  await page.getByRole("button", { name: "Add layers" }).click();
  await expectAccessible(page);
  await picker.getByRole("link", { name: "Upload data" }).click();
  const name = unique("fields").replace(" ", "");
  await page.getByLabel("Choose a file to upload").setInputFiles({
    name: `${name}.geojson`,
    mimeType: "application/geo+json",
    buffer: Buffer.from(JSON.stringify(fields)),
  });
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await page.getByRole("link", { name: "Back to your map" }).click({ timeout: 60_000 });
  await expect(rows).toHaveCount(2);
  await expect(page).toHaveURL(editor);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  // In the map, Maps is the list; from there on it stays the list.
  await maps.click();
  await expect(page).toHaveURL(/\/maps$/);
  await page.goto("/layers");
  await maps.click();
  await expect(page).toHaveURL(/\/maps$/);
});
