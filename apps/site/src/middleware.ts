/*
 * Links to the product repository are written with "/blob/release/" in the
 * Markdown pages. This puts the released version there, from the root
 * package.json, so they never have to be edited for a release. The build fails
 * when a page links to a file the repository doesn't have.
 *
 * KARTA_RELEASE in a command becomes the version number alone.
 */

import { defineMiddleware } from "astro:middleware";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { AT_VERSION, REPOSITORY, VERSION } from "./links";

const PLACEHOLDER = `${REPOSITORY}/blob/release`;
const LINK = new RegExp(`${PLACEHOLDER.replaceAll(".", "\\.")}/([^"#?]+)`, "g");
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
  return new Response(
    html.replaceAll(PLACEHOLDER, AT_VERSION).replaceAll("KARTA_RELEASE", VERSION),
    response,
  );
});
