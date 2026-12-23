// @ts-check
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://kartacms.com",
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
      expressiveCode: {
        styleOverrides: { borderRadius: "var(--karta-radius-inner)" },
      },
      // The order and groups of plan/site-map.md. Labels come from each page's title.
      sidebar: [
        {
          label: "Start here",
          items: ["docs", "docs/quick-start", "docs/your-first-map", "docs/concepts"],
        },
        {
          label: "Guides",
          items: [
            "docs/guides/register-a-postgis-table",
            "docs/guides/upload-a-file",
            "docs/guides/upload-a-raster",
            "docs/guides/replace-a-layers-data",
            "docs/guides/style-a-layer",
            "docs/guides/build-a-map",
            "docs/guides/share-a-map",
            "docs/guides/choose-how-a-layer-is-served",
            "docs/guides/add-a-remote-layer",
            "docs/guides/users-roles-and-permissions",
            "docs/guides/api-keys-and-tile-tokens",
            "docs/guides/edit-features",
            "docs/guides/export-data",
            "docs/guides/public-catalogue",
            "docs/guides/use-layers-in-other-software",
          ],
        },
        {
          label: "Deploy and operate",
          items: [
            "docs/operate/requirements",
            "docs/operate/docker-compose",
            "docs/operate/settings",
            "docs/operate/email",
            "docs/operate/single-sign-on",
            "docs/operate/backup-restore-and-upgrade",
            "docs/operate/known-limitations",
          ],
        },
        {
          label: "Reference",
          items: [
            "docs/reference/admin-api",
            "docs/reference/public-api",
            "docs/reference/ogc-api",
            "docs/reference/supported-formats",
          ],
        },
        {
          label: "Project",
          items: [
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
  ],
});
