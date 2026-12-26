import { fields } from "../support/data.ts";
import { expect, test } from "../support/test.ts";

const NEW_COLOUR = "#00a03c";

test("the Back button asks before a changed style is lost", async ({ page, api }) => {
  const layer = await api.layer(fields);
  const overview = `/layers/${layer.id}`;
  const fieldsPage = `/layers/${layer.id}/fields`;
  const styles = `/layers/${layer.id}/styles`;
  // Links, not addresses: only what one page made of the history can ask.
  const sections = page.getByRole("navigation", { name: "Layer sections" });
  await page.goto(overview);
  await sections.getByRole("link", { name: "Fields" }).click();
  await expect(page).toHaveURL(fieldsPage);
  await sections.getByRole("link", { name: "Styles" }).click();
  await expect(page).toHaveURL(styles);
  const colour = page.getByRole("textbox", { name: "Fill colour", exact: true });
  const question = page.getByRole("alertdialog", { name: "Leave without saving?" });
  await colour.fill(NEW_COLOUR);
  await expect(page.getByRole("button", { name: "Save style" })).toBeEnabled();

  // Staying keeps the page, the change and the address.
  await page.goBack();
  await expect(question).toBeVisible();
  await expect(page).toHaveURL(styles);
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
  await expect(page).toHaveURL(styles);
  await expect(colour).toHaveValue(NEW_COLOUR);

  // Leaving goes as far as the person wanted: two pages back.
  await page.evaluate(() => window.history.go(-2));
  await expect(question).toBeVisible();
  await expect(page).toHaveURL(styles);
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(overview);
  await expect(question).toBeHidden();

  // Nothing was added to the history, and a page without changes doesn't ask.
  await page.goForward();
  await expect(page).toHaveURL(fieldsPage);
  await page.goForward();
  await expect(page).toHaveURL(styles);
  await expect(colour).not.toHaveValue(NEW_COLOUR);
  await page.goBack();
  await expect(page).toHaveURL(fieldsPage);
  await expect(question).toBeHidden();

  // The distance is still known after the page was loaded again.
  await page.goForward();
  await expect(page).toHaveURL(styles);
  await page.reload();
  await colour.fill(NEW_COLOUR);
  await page.goBack();
  await expect(question).toBeVisible();
  await expect(page).toHaveURL(styles);
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(fieldsPage);
});
