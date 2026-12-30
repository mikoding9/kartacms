# Karta website: brief for coding agents

Read this file first, then `plan/site-map.md` and `plan/landing-page.md`.

## What this is

The public website for Karta, an open-source geospatial CMS for publishing spatial data. One static site that is both the landing page and the documentation. It lives in the kartaCMS repository, at `apps/site` ([D-184](../../docs/decisions/decision-log.md#d-184)). "The product repository" below, and in `plan/`, means this repository. Paths to the product's files are from the repository root. The root `AGENTS.md` describes the product; its rules about the product's code do not concern the site.

The site has two readers:

1. Someone deciding whether Karta fits their need (a GIS team lead, a developer who publishes maps).
2. Someone installing, operating or using Karta, who needs instructions.

## Decided

- **Stack:** Astro with Starlight. Static output, no server.
- **Landing page:** a custom Astro page at `/` (`src/pages/index.astro`), not Starlight's `splash` template. It uses the brand directly.
- **Documentation:** Starlight, under `/docs/`.
- **Blog:** posts under `/blog/`, one Markdown file each in `src/content/blog/`, in the landing page's look. A post makes one map of the demo, and each map has two: by hand and with the API. Follow every step on a running instance of the version the post names. The `bash` blocks of an API post, put together, must run as they are.
- **Package:** `@karta/site`, in the root pnpm workspace, with the root lockfile and Node version. Run it with `pnpm site:dev` and `pnpm site:build` from the repository root. It is not in the product's images.
- **Lint:** Biome covers the TypeScript, config and CSS files, and leaves out `plan/`, `src/assets/` and `.astro` files. CI lints and builds the site and checks its links when its files, `docs/brand/` or the root files its build reads change. When the build starts to read another file, add it to the `changes` job in `.github/workflows/ci.yml`.
- **Fonts:** Plus Jakarta Sans for headings and Inter for body text, self-hosted from npm (`@fontsource-variable`). Never load fonts from a font service.
- **Landing page art:** the page is a walk through a small museum. The pictures, icons and motion are drawn in code in `src/art/`, after works by Paul Klee, in the brand's colours: no image files and no copies of the paintings. Each picture has a wall label ("After Paul Klee, title, year"); check the title and year before adding one. Pictures are decoration (`aria-hidden`), so the words beside them must say everything. All motion must stop with the "Pause motion" button and with the system's reduced-motion setting, and must work without JavaScript.
- **Themes:** light and dark, using the brand's colour values (see "Brand" below).
- **No tracking** scripts, cookie banners or third-party embeds without the owner's approval. One is approved: Ahrefs Web Analytics, by the owner on 28 December 2026 ([D-243](../../docs/decisions/decision-log.md#d-243)). It is in `src/analytics.ts`, on every built page, and visitors are told under "Visitor statistics" in `licence-and-brand.md`. Anything else still needs approval.
- **Language:** English only for now. Keep the structure ready for Indonesian later (Starlight's i18n), but do not add it yet.
- **Domain:** `kartacms.com`, registered at Cloudflare. Set it as Astro's `site`. The landing page is `https://kartacms.com/` and the documentation is under `https://kartacms.com/docs/`.
- **Host:** a Cloudflare Worker with static assets, not Cloudflare Pages: Cloudflare advises Workers for new projects. The site is live; a merge does not deploy it. `www.kartacms.com` redirects to it through a second Worker, in `www/`. Do not deploy or change the domain or its DNS without the owner's go-ahead.
- **Licence:** the site's text is under CC BY 4.0 and the code examples in it under MIT; the code that builds the site is AGPL-3.0 like the rest of the repository (`LICENSE.md`). Do not copy text or examples from elsewhere into a page unless their licence allows it.
- **Demo:** `demo.kartacms.com`: a visitor signs in with GitHub and works as a publisher for about 3 days (a daily job deletes older accounts). Open since 25 December 2026. The note that accounts are deleted stays beside the sign-in button of the demo's own section; the top of the page goes without it, by the owner's choice. If the demo closes, set `demo.ready` in `src/links.ts` to false.

## Not decided (ask the owner; do not choose)

Nothing at the moment.

## Rules

1. **Facts come from this repository, at the same commit as the site.** Use the root `README.md`, `docs/status.md`, `docs/architecture/05-deployment.md`, `docs/operations.md`, `CHANGELOG.md` and the OpenAPI documents in `apps/karta-app/server/openapi/`. Do not describe a feature, command, setting or limit that you have not found there. If the site and the product disagree, the product is right. The version shown on the site is read from the root `package.json` (`src/links.ts`): never write it by hand. In Markdown, link to a file of the repository as `https://github.com/mikoding9/kartacms/blob/release/<path>`: `src/middleware.ts` puts the version in, and the build fails if the file does not exist. In a command, write `KARTA_RELEASE` for the version number.
   One guide is not here: `guides/make-maps-with-an-agent.md` is a link to `apps/karta-app/server/guide/agent-guide.md`, which every Karta server also gives to AI agents ([D-244](../../docs/decisions/decision-log.md#d-244)). Change it there. A server test runs its examples.
2. **Say what is not there.** Karta is before 1.0.0 and its API is not stable. The site says so plainly. Out of scope for version 1, and never to be implied: serving WMS or WMTS, server-rendered map images, tile grids other than Web Mercator, multi-tenancy, a Helm chart, SLD.
3. **Names.** Write "Karta", capital K, wherever people read the name. Write "kartaCMS" (exactly so) only in the HTML title and meta description, in licence and legal text, in the link to the repository, and where a reader could not tell what "Karta" refers to. Technical names are never changed: `kartacms` (repository, packages), `karta-app`, `karta-worker`, the `karta` and `karta_data` schemas, `KARTA_*` environment variables.
4. **Plain language.** Short sentences, common words, one idea per sentence. Explain a technical term the first time it appears. No marketing superlatives ("blazing fast", "powerful", "seamless") and no claims without a source in the product repository. Do not use the em dash.
5. **No invented material.** No testimonials, user counts, customer logos, benchmarks or comparisons with other products unless the owner supplies them. The one comparison the owner asked for is `which-one-fits-you.md`: each claim comes from the other project's own documentation, with the date and versions checked at the end of the page. Check all of it again when you change it.
6. **Screenshots** are taken from a running instance of the version the site shows, never mocked up, and never show a real person's data. They are in `src/assets/screens/`, at twice the size, in the light theme, with the sidebar folded and cut to the content. Guides name the buttons and tabs of the panel, and do not describe its layout.
7. **Accessibility.** Body text at least 4.5 to 1 against its background, visible keyboard focus, real headings in order, alt text on every image, and links inside running text underlined (the brand's link colour is too close to the text colour to mark a link by colour alone).
8. **Ask before** adding a dependency beyond Astro, Starlight and their official integrations, and before anything in "Not decided".

## Brand

The brand is in `docs/brand/`, used in place: never copy it here. Read `docs/brand/brand-guidelines.md` before any visual work. The points that matter most here:

- Use the logo files as they are. Do not rebuild the logo from text and shapes, recolour it, or change its tiles.
- Light backgrounds take the full-colour logo; dark ones take the `-on-dark` files.
- The mark needs at least 24 px of height. Below that, use `docs/brand/svg/karta-mark-small.svg` or `docs/brand/svg/favicon.svg`.
- Keep the clear space: a quarter of the mark's height on every side.
- Colours and their roles are in `docs/brand/tokens/`. Moss `#3F4A2A` is the primary colour in the light theme; in the dark theme the primary is `#A6B276` with Ink text. The full dark palette is in the guidelines under "Dark theme", and `apps/karta-app/web/src/brand/theme.css` shows how the admin panel maps the same values.
- Ochre, Wheat and Sage are never body text on a light background.
- Maps shown on the site keep blue `#1463FF` for drawing tools and orange `#FF7A1A` for highlights. The brand's browns and greens disappear on most basemaps.

The website and the admin panel should look like the same product: same colours, same fonts, same corner radii (8 px for cards, 6 px for buttons and inside cards).

## Where the work stands

- Done: the project setup, a first landing page from `plan/landing-page.md` (copy) and `plan/landing-page-design.html` (layout, light theme, for reference only), and the documentation from `plan/site-map.md`. `src/pages/index.astro` is now the source of the landing page's words; the two landing-page files in `plan/` are a record of the first draft.
- With each release: add it to `docs/project/changelog.md`, and check the roadmap, the concepts and the landing page against the product's `CHANGELOG.md`.
- Written on 25 December 2026, for `main` before 0.6.0: all documentation pages. They describe features that 0.5.0 does not have (photos and PDFs, editing registered tables, GitHub sign-in, personal teams, storage limits, the background role), so do not deploy them before that release. Compared again with `main` at `94592c4`, the last code change before the release: every button and tab the guides name is in the panel's code.
- Taken on 25 December 2026, from 0.6.0 with sample data from Natural Earth: the screenshots. After 0.7.0: those of the map editor and the map viewer. On 28 December 2026, for 0.10.0, with the sample data that comes with Karta ("Try it with sample data"): the style editor, the map editor with its Layout, its page and the Publishing tab. On 29 December 2026, for 0.12.0, with made-up schools and flood zones: the recipe editor and "Made from". On 30 December 2026, for 0.13.0: the recipes with steepness and with a tool, with made-up data, and the pictures of the blog in `src/assets/blog/`, with the real earthquakes of the USGS. Take the others again when their page changes.
- Written on 25 December 2026, for 0.7.0: `guides/design-a-map.md` and changes in `guides/build-a-map.md`. Do not deploy them before that release.
- Test every command in a guide against a clean checkout before publishing it. The first start is the part that breaks most easily: `create-token.sh` must run before `karta-app` starts, and Hatchet refuses an admin password without a capital letter or longer than 64 characters.

At each step, report what you checked and what you did not.
