import { expect, expectAccessible, expectColour, test } from "../support/test.ts";

test("make a map public, and open its link signed out", { tag: "@phone" }, async ({
  page,
  visitor,
  api,
  layer,
}) => {
  const map = await api.map([layer]);
  await page.goto(`/maps/${map.id}`);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const share = page.getByRole("dialog", { name: `Share “${map.title}”` });
  const isPublic = share.getByRole("radio", { name: "Public" });
  await expect(share.getByRole("radio", { name: "Private" })).toBeChecked();
  await expectAccessible(page);

  await isPublic.click();
  const confirm = page.getByRole("alertdialog", { name: "Make this map public?" });
  await expect(confirm.getByRole("list", { name: "Private layers" })).toContainText(layer.title);
  // Nothing changes until it is confirmed.
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(isPublic).not.toBeChecked();
  await isPublic.click();
  await confirm.getByRole("button", { name: "Make public" }).click();
  await expect(confirm).toBeHidden();
  await expect(isPublic).toBeChecked();
  const link = await share.getByRole("link", { name: "Open the viewer" }).getAttribute("href");

  await visitor.goto(link ?? "");
  const shown = visitor.getByRole("region", { name: `Map: ${map.title}` });
  await expect(shown).toBeVisible();
  await expectColour(shown);
  await expectAccessible(visitor);
});
