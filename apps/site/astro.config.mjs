// @ts-check
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { analytics } from "./src/analytics.ts";
import { preview } from "./src/preview.ts";

const SITE = "https://kartacms.com";

/** Pages that are of no use as a search result: out of the sitemap, and `noindex` on the page. */
const NOT_FOR_SEARCH = ["/feedback/"];

/**
 * What search engines are told (robots.txt and the sitemap), checked at every build:
 * the sitemap has the public pages only, and robots.txt names it.
 * @returns {import("astro").AstroIntegration}
 */
function crawlContract() {
  return {
    name: "karta-crawl-contract",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        const { readFile, writeFile } = await import("node:fs/promises");
        const file = new URL("sitemap-0.xml", dir);
        const all = await readFile(file, "utf8");
        const entry = (path) => `<url><loc>${SITE}${path}</loc></url>`;
        let kept = all;
        for (const path of NOT_FOR_SEARCH) {
          if (!kept.includes(entry(path)))
            throw new Error(`The sitemap has no ${path} to leave out.`);
          kept = kept.replace(entry(path), "");
          const page = await readFile(new URL(`${path.slice(1)}index.html`, dir), "utf8");
          if (!page.includes('<meta name="robots" content="noindex,follow"')) {
            throw new Error(`${path} is out of the sitemap but has no noindex.`);
          }
        }
        const addresses = [...kept.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
        const wrong = addresses.filter(
          (address) => !address.startsWith(`${SITE}/`) || address.includes("/404"),
        );
        if (addresses.length === 0 || wrong.length > 0) {
          throw new Error(`The sitemap is empty or names pages it should not: ${wrong.join(", ")}`);
        }
        await writeFile(file, kept);
        const robots = await readFile(new URL("robots.txt", dir), "utf8");
        if (!robots.includes(`Sitemap: ${SITE}/sitemap-index.xml`)) {
          throw new Error("robots.txt does not name the sitemap.");
        }
      },
    },
  };
}

/**
 * Every built page has the analytics script exactly once (D-243).
 * @returns {import("astro").AstroIntegration}
 */
function analyticsOnce() {
  return {
    name: "karta-analytics-once",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        const { readdir, readFile } = await import("node:fs/promises");
        const pages = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".html"));
        for (const page of pages) {
          const html = await readFile(new URL(page, dir), "utf8");
          const count = html.split(`<script src="${analytics.src}"`).length - 1;
          if (count !== 1) throw new Error(`${page} has the analytics script ${count} times.`);
        }
      },
    },
  };
}

export default defineConfig({
  site: SITE,
  integrations: [
    starlight({
      // Goes into every page's HTML title, so it is the full product name.
      // On screen the logo replaces it.
      title: "kartaCMS",
      logo: {
        light: "../../docs/brand/svg/karta-logo.svg",
        dark: "../../docs/brand/svg/karta-logo-on-dark.svg",
        // Empty on purpose: the hidden title beside the logo already names the link.
        alt: "",
        replacesTitle: true,
      },
      favicon: "/favicon.svg",
      head: [
        {
          tag: "link",
          attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
        },
        // The same picture as the landing page's, in src/layouts/Site.astro.
        {
          tag: "meta",
          attrs: { property: "og:image", content: `${SITE}${preview.path}` },
        },
        { tag: "meta", attrs: { property: "og:image:width", content: `${preview.width}` } },
        { tag: "meta", attrs: { property: "og:image:height", content: `${preview.height}` } },
        { tag: "meta", attrs: { property: "og:image:alt", content: preview.alt } },
      ],
      customCss: [
        "@fontsource-variable/inter",
        "@fontsource-variable/plus-jakarta-sans",
        "../../docs/brand/tokens/tokens.css",
        "./src/styles/theme.css",
        "./src/styles/starlight.css",
      ],
      social: [
        {
          icon: "github",
          label: "kartaCMS on GitHub",
          href: "https://github.com/mikoding9/kartacms",
        },
      ],
      components: {
        Footer: "./src/components/DocsFooter.astro",
        Head: "./src/components/DocsHead.astro",
      },
      expressiveCode: {
        styleOverrides: { borderRadius: "var(--karta-radius-inner)" },
      },
      // The order and groups of plan/site-map.md. Labels come from each page's title.
      sidebar: [
        {
          label: "Start here",
          items: ["docs", "docs/concepts", "docs/quick-start", "docs/your-first-map"],
        },
        {
          label: "Add data",
          items: [
            "docs/guides/register-a-postgis-table",
            "docs/guides/upload-a-file",
            "docs/guides/upload-a-raster",
            "docs/guides/add-a-remote-layer",
            "docs/guides/make-a-layer-from-other-layers",
            "docs/guides/replace-a-layers-data",
            "docs/guides/keep-a-layer-up-to-date",
          ],
        },
        {
          label: "Edit data",
          items: [
            "docs/guides/edit-features",
            "docs/guides/fields-and-rules",
            "docs/guides/export-data",
          ],
        },
        {
          label: "Make and share maps",
          items: [
            "docs/guides/style-a-layer",
            "docs/guides/build-a-map",
            "docs/guides/design-a-map",
            "docs/guides/share-a-map",
            "docs/guides/public-catalogue",
            "docs/guides/choose-how-a-layer-is-served",
          ],
        },
        {
          label: "People and access",
          items: [
            "docs/guides/people-teams-and-permissions",
            "docs/guides/api-keys-and-tile-tokens",
          ],
        },
        {
          label: "Connect other software",
          items: [
            "docs/guides/use-layers-in-other-software",
            "docs/guides/load-data-from-a-script",
            "docs/guides/connect-an-agent",
            "docs/guides/make-maps-with-an-agent",
            "docs/guides/webhooks",
            "docs/guides/write-a-custom-tool",
          ],
        },
        {
          label: "Deploy and operate",
          items: [
            "docs/operate/requirements",
            "docs/operate/docker-compose",
            "docs/operate/check-a-release",
            "docs/operate/settings",
            "docs/operate/email",
            "docs/operate/single-sign-on",
            "docs/operate/backup-restore-and-upgrade",
            "docs/operate/monitoring",
            "docs/operate/custom-tools",
            "docs/operate/known-limitations",
          ],
        },
        {
          label: "Reference",
          items: [
            "docs/reference/admin-api",
            "docs/reference/public-api",
            "docs/reference/ogc-api",
            "docs/reference/api-stability",
            "docs/reference/supported-formats",
          ],
        },
        {
          label: "Project",
          items: [
            "docs/project/why-karta",
            "docs/project/which-one-fits-you",
            "docs/project/roadmap",
            "docs/project/changelog",
            "docs/project/contributing",
            "docs/project/security",
            "docs/project/architecture",
            "docs/project/licence-and-brand",
          ],
        },
      ],
    }),
    crawlContract(),
    analyticsOnce(),
  ],
});
