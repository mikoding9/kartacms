/*
 * Links to the product repository are written with "/blob/release/" in the
 * Markdown pages. This puts the released version there, from the root
 * package.json, so they never have to be edited for a release. The build fails
 * when a page links to a file the repository doesn't have.
 *
 * KARTA_RELEASE in a command becomes the version number alone.
 *
 * A screenshot in the documentation (src/assets/screens/screen-*.webp) becomes a
 * link to its full size, because the text column is narrower than the picture.
 */

import { defineMiddleware } from "astro:middleware";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { AT_VERSION, REPOSITORY, VERSION } from "./links";

const PLACEHOLDER = `${REPOSITORY}/blob/release`;
const LINK = new RegExp(`${PLACEHOLDER.replaceAll(".", "\\.")}/([^"#?]+)`, "g");
const SCREEN = /<img\b[^>]*\bsrc="([^"]*screen-[^"]*)"[^>]*>/g;
const ROOT = resolve(process.cwd(), "../..");

export const onRequest = defineMiddleware(async ({ url }, next) => {
  const response = await next();
  if (!response.headers.get("content-type")?.startsWith("text/html")) return response;

  const html = await response.text();
  for (const [, path = ""] of html.matchAll(LINK)) {
    if (!existsSync(resolve(ROOT, path))) {
      throw new Error(`${url.pathname} links to ${path}, which is not in the repository`);
    }
  }
  let page = html.replaceAll(PLACEHOLDER, AT_VERSION).replaceAll("KARTA_RELEASE", VERSION);
  if (url.pathname.startsWith("/docs/")) {
    page = page.replace(SCREEN, (img, src) => `<a class="screen" href="${src}">${img}</a>`);
  }
  return new Response(page, response);
});
