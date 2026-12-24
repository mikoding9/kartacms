# Karta website

The public website for Karta (kartaCMS): the landing page and the user documentation in one static site, built with Astro and Starlight. It is part of the kartaCMS repository but not of the product or its images ([D-184](../../docs/decisions/decision-log.md#d-184)).

The landing page is built, with placeholders for its screenshot and commands. The documentation has all its pages, but most say "Not written yet".

## Development

You need Node.js (the version in the repository's `.node-version`) and pnpm. From the repository root:

```sh
pnpm install
pnpm site:dev                        # local server; the documentation is at /docs/
pnpm site:build                      # static site in apps/site/dist/
pnpm --filter @karta/site preview    # serve dist/ locally
```

`/docs/style-check/` shows every text element in the brand's colours. It is a draft page, so it exists in `pnpm site:dev` but not in the built site or in the sidebar.

## Files

| Path | What it is |
|---|---|
| `AGENTS.md` | The brief: the rules, what is decided and what is not |
| `LICENSE.md` | Which licence covers what: CC BY 4.0 for the text, MIT for the code examples |
| `astro.config.mjs` | Site address, logo, fonts, sidebar |
| `src/pages/index.astro` | The landing page |
| `src/art/` | The landing page's pictures, icons and motion, drawn in code |
| `src/links.ts` | Where the landing page's links go, and the version shown |
| `src/styles/theme.css` | The brand's light and dark values, for the whole site |
| `src/styles/starlight.css` | Maps those values to Starlight's variables |
| `src/styles/site.css` | Base styles for pages outside the documentation |
| `src/content/docs/docs/` | The documentation pages, served under `/docs/` |
| `plan/site-map.md` | Every page of the site, with where its content comes from |
| `plan/landing-page.md` | Draft copy for the landing page |
| `plan/landing-page-design.html` | The landing page's layout, as a static design reference |

The site also reads these files from the rest of the repository:

| Path | What for |
|---|---|
| [`docs/brand/`](../../docs/brand/README.md) | Logo files and colour tokens |
| `package.json` (root) | The version the site shows |

`public/favicon.svg` and `public/apple-touch-icon.png` are copies of `docs/brand/svg/favicon.svg` and `docs/brand/png/karta-icon-180.png`, because they need fixed addresses. Copy them again when the brand changes.
