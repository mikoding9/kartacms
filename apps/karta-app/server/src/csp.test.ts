/**
 * The pages' policy (D-182), on the real pages: the web package's own HTML, and
 * what `pnpm build` made of it where that has run.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { guardHtml, inlineScriptHashes, pagePolicy } from "./csp.js";
import { mountSpa } from "./spa.js";

const sha = (code: string) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`;

function directives(policy: string | null): Map<string, string[]> {
  return new Map(
    (policy ?? "").split("; ").map((d): [string, string[]] => {
      const [name = "", ...sources] = d.split(" ");
      return [name, sources];
    }),
  );
}

describe("inlineScriptHashes", () => {
  it("hashes the text between the tags exactly, and only scripts without a src", () => {
    const html =
      '<script>\n  a("</p>");\n</script><script type="module" crossorigin src="/x.js"></script><script data-src="y">b</script>';
    expect(inlineScriptHashes(html)).toEqual([sha('\n  a("</p>");\n'), sha("b")]);
  });

  it("reads line ends as a browser does", () => {
    expect(inlineScriptHashes("<script>a\r\nb\rc</script>")).toEqual([sha("a\nb\nc")]);
  });
});

const web = fileURLToPath(new URL("../../web/", import.meta.url));
const dirs: [string, string][] = [
  ["source", web],
  ["built", join(web, "dist/")],
];

describe.each(dirs)("the %s pages", (kind, dir) => {
  const there = existsSync(join(dir, "index.html"));
  /** The pages behind karta-app, with a title that was not escaped as it should be. */
  function served() {
    const app = new Hono();
    mountSpa(app, dir, async () => ({
      status: 200,
      head: "<title><script>alert(1)</script></title>",
    }));
    return app;
  }

  it.skipIf(!there)("allow their inline scripts and nothing else inline", async () => {
    for (const [path, framing, file] of [
      ["/", "'none'", "index.html"],
      ["/layers/x", "'none'", "index.html"],
      ["/docs/api", "'none'", "index.html"],
      ["/index.html", "'none'", "index.html"],
      ["/m/city", "*", "viewer.html"],
      ["/explore", "*", "viewer.html"],
      ["/viewer.html", "*", "viewer.html"],
    ] as const) {
      const res = await served().request(path);
      const html = await res.text();
      const policy = directives(res.headers.get("content-security-policy"));
      // The file's own: the theme's, and in the built viewer page the one that asks for
      // the map's files (M46). The script in the title is not among them.
      const own = inlineScriptHashes(readFileSync(join(dir, file), "utf8"));
      expect(own.length, path).toBeGreaterThan(0);
      expect(policy.get("script-src"), path).toEqual(["'self'", ...own]);
      expect(policy.get("frame-ancestors"), path).toEqual([framing]);
      expect(policy.get("base-uri"), path).toEqual(["'none'"]);
      expect(policy.get("object-src"), path).toEqual(["'none'"]);
      expect(policy.get("form-action"), path).toEqual(["'self'"]);
      if (path === "/m/city") {
        expect(html).toContain("<script>alert(1)</script>");
        expect(policy.get("script-src")).not.toContain(sha("alert(1)"));
      }
    }
  });

  it.skipIf(!there || kind === "source")("load scripts and styles from karta-app only", () => {
    for (const page of ["index.html", "viewer.html"]) {
      const html = readFileSync(join(dir, page), "utf8");
      for (const [, url] of html.matchAll(/\s(?:src|href)="([^"]*)"/g)) {
        expect(url, page).toMatch(/^\/(?!\/)/);
      }
      expect(html, page).not.toMatch(/\son[a-z]+\s*=|javascript:/i);
    }
  });
});

describe("pagePolicy", () => {
  const policy = pagePolicy("<p></p>", "*");

  it("never allows eval, nor inline scripts without a hash", () => {
    expect(directives(policy).get("script-src")).toEqual(["'self'"]);
    expect(policy).not.toContain("unsafe-eval");
  });

  it("works on a site served over http: nothing is upgraded, and http is allowed", () => {
    expect(policy).not.toContain("upgrade-insecure-requests");
    for (const name of ["img-src", "connect-src"]) {
      expect(directives(policy).get(name)).toEqual(expect.arrayContaining(["http:", "https:"]));
    }
  });

  it("follows the file it was given at start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "karta-csp-"));
    writeFileSync(join(dir, "index.html"), "<script>other()</script>");
    const app = new Hono();
    mountSpa(app, dir);
    const res = await app.request("/maps");
    expect(res.headers.get("content-security-policy")).toContain(sha("other()"));
  });
});

describe("guardHtml", () => {
  it("gives an HTML answer a policy without scripts, and leaves the rest alone", async () => {
    const page = new Response("<h1>Error</h1>", {
      status: 400,
      headers: { "content-type": "text/html", "set-cookie": "a=b" },
    });
    const guarded = guardHtml(page);
    expect(guarded.status).toBe(400);
    expect(guarded.headers.get("set-cookie")).toBe("a=b");
    expect(guarded.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await guarded.text()).toBe("<h1>Error</h1>");
    const json = Response.json({});
    expect(guardHtml(json)).toBe(json);
  });
});
