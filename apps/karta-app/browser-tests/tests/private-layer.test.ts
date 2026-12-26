import type { APIRequestContext } from "@playwright/test";
import { Api, unique } from "../support/api.ts";
import { fields } from "../support/data.ts";
import { APP_URL } from "../support/stack.ts";
import {
  expect,
  expectAccessible,
  expectColour,
  onlyOurs,
  shareOf,
  signedOut,
  test,
} from "../support/test.ts";

const PASSWORD = "a long password for a test";
const LOST = "#e0007a";
const KEPT = "#0050d8";

/** The same squares further east, so that neither layer covers the other. */
const eastern = {
  ...fields,
  features: fields.features.map((feature) => ({
    ...feature,
    geometry: {
      ...feature.geometry,
      coordinates: feature.geometry.coordinates.map((ring) =>
        ring.map(([x = 0, y = 0]) => [x + 1, y]),
      ),
    },
  })),
};

/** A publisher who may make maps public but manages none of the layers, signed in on `request`. */
async function signInPublisher(api: Api, request: APIRequestContext): Promise<Api> {
  const name = unique("Pat");
  const email = `${name.replace(" ", ".").toLowerCase()}@example.com`;
  const { team } = await api.call("POST", "/api/teams", {
    name: unique("Team"),
    canMakePublic: true,
  });
  const user = { name, email, role: "publisher", teamIds: [team.id] };
  const { link } = await api.call("POST", "/api/users", user);
  const theirs = new Api(request);
  const token = new URL(link.url).pathname.split("/").at(-1);
  await theirs.call("POST", `/api/invitations/${token}`, { password: PASSWORD });
  await theirs.call("POST", "/api/auth/sign-in/email", { email, password: PASSWORD });
  return theirs;
}

test("a layer made private leaves other people's public maps", async ({
  page,
  api,
  browser,
  playwright,
}) => {
  const [lost, kept] = await Promise.all([api.layer(fields), api.layer(eastern)]);
  await api.paint(lost, LOST);
  await api.paint(kept, KEPT);
  for (const layer of [lost, kept])
    await api.call("PATCH", `/api/layers/${layer.id}`, { visibility: "public" });
  // A map that an admin makes public opens its layers itself, private or not (D-170), so
  // the map that loses the layer is a publisher's. The admin's own keeps showing it.
  const signedIn = await playwright.request.newContext({ baseURL: APP_URL, ...signedOut });
  const publisher = await signInPublisher(api, signedIn);
  const theirMap = await publisher.map([lost, kept]);
  await publisher.makePublic(theirMap);
  await signedIn.dispose();
  const adminMap = await api.map([lost]);
  await api.makePublic(adminMap);

  const context = await browser.newContext(signedOut);
  await onlyOurs(context);
  const visitor = await context.newPage();
  const shown = visitor.getByRole("region", { name: `Map: ${theirMap.title}` });

  const tile = await test.step("a visitor sees both layers", async () => {
    const sent = visitor.waitForResponse(
      (res) => res.url().includes(lost.slug) && res.url().includes("/tiles/") && res.ok(),
    );
    await visitor.goto(`/m/${theirMap.slug}`);
    await expectColour(shown, LOST);
    await expectColour(shown, KEPT);
    return (await sent).url();
  });
  const tileStatus = async () => (await context.request.get(tile)).status();
  expect(await tileStatus()).toBe(200);

  await test.step("the admin makes one private", async () => {
    await page.goto(`/layers/${lost.id}`);
    const visibility = page.getByRole("radiogroup", { name: "Visibility" });
    await visibility.getByRole("radio", { name: "Private" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Make this layer private?" });
    await expect(confirm.getByRole("link", { name: adminMap.title })).toBeVisible();
    await expect(confirm.getByRole("link", { name: theirMap.title })).toHaveCount(0);
    await confirm.getByRole("button", { name: "Make private" }).click();
    await expect(confirm).toBeHidden();
    await expect(visibility.getByRole("radio", { name: "Private" })).toBeChecked();
  });

  await test.step("the visitor gets neither its tiles nor its colour", async () => {
    await expect.poll(tileStatus, { message: "the tile is refused" }).toBeGreaterThanOrEqual(401);
    expect(await tileStatus()).toBeLessThan(500);
    await visitor.reload();
    await expectColour(shown, KEPT);
    expect(await shareOf(shown, LOST)).toBe(0);
    await expect(visitor.getByText(lost.title)).toHaveCount(0);
    await expectAccessible(visitor);
  });

  await test.step("the admin's map keeps showing it, as the panel said", async () => {
    await visitor.goto(`/m/${adminMap.slug}`);
    await expectColour(visitor.getByRole("region", { name: `Map: ${adminMap.title}` }), LOST);
  });
  await context.close();
});
