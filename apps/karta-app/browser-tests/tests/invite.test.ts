import { unique } from "../support/api.ts";
import { fields } from "../support/data.ts";
import { expect, expectAccessible, onlyOurs, signedOut, test } from "../support/test.ts";

const PASSWORD = "a long password for a test";

test("invite a viewer, who sees only what their team may read", async ({ page, api, browser }) => {
  const [open, closed] = await Promise.all([api.layer(fields), api.layer(fields)]);
  const { team } = await api.call("POST", "/api/teams", { name: unique("Team") });
  await api.call("PUT", `/api/layers/${open.id}/permissions/${team.id}`, { rowFilter: null });
  const name = unique("Vera");
  const email = `${name.replace(" ", ".").toLowerCase()}@example.com`;

  const link = await test.step("the admin invites them", async () => {
    await page.goto("/access/users");
    await page.getByRole("button", { name: "Add user" }).click();
    const form = page.getByRole("dialog", { name: "Add user" });
    await form.getByLabel("Name").fill(name);
    await form.getByLabel("Email").fill(email);
    await form.getByRole("radio", { name: "Viewer" }).check();
    await form.getByRole("combobox", { name: "Teams" }).fill(team.name);
    await page.getByRole("option", { name: team.name }).click();
    // By keyboard: a message about another test's job may lie over the button.
    await form.getByRole("button", { name: "Add user" }).press("Enter");
    const done = page.getByRole("dialog", { name: `Invite link for ${name}` });
    return done.getByRole("textbox", { name: "Invite link" }).inputValue();
  });

  const context = await browser.newContext(signedOut);
  await onlyOurs(context);
  const theirs = await context.newPage();

  await test.step("they set a password and sign in", async () => {
    await theirs.goto(link);
    await expect(theirs.getByText(email)).toBeVisible();
    await expectAccessible(theirs);
    await theirs.getByLabel("New password").fill(PASSWORD);
    await theirs.getByLabel("Repeat the password").fill(PASSWORD);
    await theirs.getByRole("button", { name: "Set password" }).click();
    await expect(theirs).toHaveURL(/\/login/);
    await theirs.getByLabel("Email").fill(email);
    await theirs.getByLabel("Password").fill(PASSWORD);
    await theirs.getByRole("button", { name: "Sign in" }).click();
    await expect(theirs).toHaveURL("/");
  });

  await test.step("they see their team's layer, and nothing for admins", async () => {
    const menu = theirs.getByRole("navigation", { name: "Main" });
    await menu.getByRole("link", { name: "Layers" }).click();
    await expect(theirs.getByRole("link", { name: open.title })).toBeVisible();
    await expect(theirs.getByRole("link", { name: closed.title })).toHaveCount(0);
    await expect(theirs.getByRole("button", { name: "Add layer" })).toHaveCount(0);
    await expect(menu.getByRole("link", { name: "People" })).toHaveCount(0);
    // Nor by address.
    await theirs.goto(`/layers/${closed.id}`);
    await expect(theirs.getByText("Layer not found")).toBeVisible();
    await theirs.goto("/access/users");
    await expect(theirs.getByText("Only admins can see this.")).toBeVisible();
    // They read the layer, and can't change it.
    await theirs.goto(`/layers/${open.id}/data`);
    await expect(theirs.getByRole("gridcell", { name: "North Field" })).toBeVisible();
    await expect(theirs.getByRole("button", { name: "Add feature" })).toHaveCount(0);
  });
  await context.close();
});
