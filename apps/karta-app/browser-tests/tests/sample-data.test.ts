import { Api, unique } from "../support/api.ts";
import {
  expect,
  expectAccessible,
  expectColour,
  onlyOurs,
  signedOut,
  test,
} from "../support/test.ts";

const PASSWORD = "a long password for a test";
const TITLE = "Earthquakes of the last ten years";
/** The shallow earthquakes: three quarters of their yellow over the bare globe. */
const SHALLOW = "#c69c2d";

test("try it with sample data, take the map apart, and remove it all", async ({ api, browser }) => {
  // Each person has it at most once, and the tests share the admin: so a publisher of its own.
  const name = unique("Sam");
  const email = `${name.replace(" ", ".").toLowerCase()}@example.com`;
  const { team } = await api.call("POST", "/api/teams", { name: unique("Team") });
  const user = { name, email, role: "publisher", teamIds: [team.id] };
  const { link } = await api.call("POST", "/api/users", user);
  const context = await browser.newContext(signedOut);
  await onlyOurs(context);
  const theirs = new Api(context.request);
  const token = new URL(link.url).pathname.split("/").at(-1);
  await theirs.call("POST", `/api/invitations/${token}`, { password: PASSWORD });
  await theirs.call("POST", "/api/auth/sign-in/email", { email, password: PASSWORD });
  const page = await context.newPage();

  const map = page.getByRole("region", { name: `Map: ${TITLE}` });
  await test.step("one click loads it, and opens the map", async () => {
    // The Maps page offers it only while it is empty, and other tests make public maps.
    await page.goto("/");
    await page.getByRole("button", { name: "Try it with sample data" }).click();
    await expect(page.getByRole("dialog", { name: "Try it with sample data" })).toBeVisible();
    // The worker loads the file, and the map is made after that.
    await expect(page).toHaveURL(/\/maps\/[0-9a-f-]{36}\?page/, { timeout: 60_000 });
    await expect(map).toBeVisible();
  });

  await test.step("it explains itself, also without a basemap", async () => {
    await expectColour(map, SHALLOW, 0.001);
    await expect(page.getByText(/^[\d,]+ earthquakes in view$/)).toBeVisible();
    await expect(page.getByText("Things to try")).toBeVisible();
  });

  await test.step("the dashboard doesn't count it as the person's own work", async () => {
    await page.goto("/");
    await expect(page.getByText("0 of 4 done.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open the map" })).toBeVisible();
    await expectAccessible(page);
  });

  await test.step("one click removes it all", async () => {
    const { sample } = await theirs.call("GET", "/api/sample");
    expect(sample.layers).toHaveLength(2);
    await page.getByRole("button", { name: "Remove the sample data" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Remove the sample data?" });
    const goes = dialog.getByRole("list", { name: "Goes" }).getByRole("listitem");
    await expect(goes).toHaveCount(4);
    await expectAccessible(page);
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Try it with sample data" })).toBeVisible();
    expect(await theirs.call("GET", "/api/sample")).toEqual({ sample: null });
    // The lists also have what others made public.
    const [{ maps }, { layers }, { uploads }] = await Promise.all(
      ["maps", "layers", "uploads"].map((what) => theirs.call("GET", `/api/${what}`)),
    );
    const left = [...maps, ...layers].map((item: { id: string }) => item.id);
    for (const { id } of [sample.map, ...sample.layers]) expect(left).not.toContain(id);
    expect(uploads).toEqual([]);
  });
  await context.close();
});
