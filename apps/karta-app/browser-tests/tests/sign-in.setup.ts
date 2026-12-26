import { expect, test } from "@playwright/test";
import { ADMIN, ADMIN_STATE } from "../support/stack.ts";

// Once for all tests: the server limits how often one may sign in.
test("sign in as the admin", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password").fill(ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("link", { name: "Maps" }).first()).toBeVisible();
  await page.context().storageState({ path: ADMIN_STATE });
});
