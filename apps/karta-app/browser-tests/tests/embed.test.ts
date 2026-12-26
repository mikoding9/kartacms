import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { embedSnippet, viewerUrl } from "../../web/src/maps/share.ts";
import { APP_URL } from "../support/stack.ts";
import { expect, expectAccessible, expectColour, signedOut, test } from "../support/test.ts";

test.use(signedOut);

/**
 * Another site with this in its page. A real server: Chromium doesn't
 * let a page that it takes for the internet's frame one of this machine.
 */
async function serveSite(body: string): Promise<string> {
  const page = `<!doctype html>
    <html lang="en">
      <head>
        <title>Our fields</title>
        <meta name="viewport" content="width=device-width">
      </head>
      <body><main><h1>Our fields</h1>${body}</main></body>
    </html>`;
  const server = createServer((_, answer) => {
    answer.setHeader("Content-Type", "text/html; charset=utf-8").end(page);
  });
  // It doesn't keep the test runner waiting at the end.
  server.unref();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}/`;
}

test("a public map draws in a page of another site", { tag: "@phone" }, async ({
  page,
  api,
  layer,
}) => {
  const map = await api.map([layer]);
  await api.makePublic(map);
  // The code that the Share dialog gives, made by the same function.
  const code = embedSnippet(viewerUrl(APP_URL, map.slug, true), map.title);
  const site = await serveSite(code);
  // Before the rule that lets no test read another server.
  await page.route(site, (route) => route.continue());
  await page.goto(site);
  const frame = page.frameLocator(`iframe[title="${map.title}"]`);
  await expect(frame.getByRole("heading", { name: map.title })).toBeVisible();
  await expectColour(frame.getByRole("region", { name: `Map: ${map.title}` }));
  // In a frame, the list of layers starts folded.
  await expect(frame.getByRole("checkbox", { name: layer.title })).toBeHidden();
  await frame.getByRole("button", { name: "Layers" }).click();
  await expect(frame.getByRole("checkbox", { name: layer.title })).toBeVisible();
  await expectAccessible(page);
});
