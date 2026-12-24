/**
 * The Content Security Policy of the HTML that karta-app serves (D-182).
 *
 * Scripts come from karta-app alone; a page's own inline script is allowed by
 * its hash, worked out from the built file and never written down. The head
 * tags put in per page (D-124) are no part of that, so a script that got into a
 * title through a fault in the escaping would still not run.
 */
import { createHash } from "node:crypto";

/** Who may show the page in a frame: any site (the viewer, D-073) or none. */
export type Framing = "*" | "'none'";

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

/** The CSP sources of the inline scripts of a built page. */
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  // A browser hashes what its parser read, and that has only \n.
  for (const [, attributes = "", code = ""] of html.replace(/\r\n?/g, "\n").matchAll(SCRIPT)) {
    if (/(^|\s)src\s*=/i.test(attributes)) continue;
    hashes.add(`'sha256-${createHash("sha256").update(code).digest("base64")}'`);
  }
  return [...hashes];
}

/** The policy of a built page, from its HTML. */
export function pagePolicy(html: string, framing: Framing): string {
  return [
    "default-src 'self'",
    ["script-src 'self'", ...inlineScriptHashes(html)].join(" "),
    // MapLibre, Base UI and the API reference set styles from script.
    "style-src 'self' 'unsafe-inline'",
    // Basemaps, remote layers, storage and pictures in popups are wherever people
    // chose, over http too. data: and blob: are MapLibre's and the previews'.
    "img-src http: https: data: blob:",
    "connect-src http: https: data: blob:",
    "font-src 'self' data:",
    // blob: is how MapLibre starts its worker when it can't load the file directly.
    "worker-src 'self' blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    `frame-ancestors ${framing}`,
  ].join("; ");
}

/** For HTML that is not ours and has no script, such as better-auth's error page. */
const PLAIN_PAGE_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Gives an answer that is an HTML page the policy of a page without scripts. */
export function guardHtml(response: Response): Response {
  if (!response.headers.get("content-type")?.startsWith("text/html")) return response;
  const guarded = new Response(response.body, response);
  guarded.headers.set("Content-Security-Policy", PLAIN_PAGE_POLICY);
  return guarded;
}
