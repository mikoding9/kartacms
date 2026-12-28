/**
 * What search engines and link previews read (D-124): head tags for the
 * viewer page at `/explore`, `/explore/layers/:slug` and `/m/:slug`, and the
 * root files `/robots.txt` and `/sitemap.xml`.
 *
 * - A public map's tags are filled in even when the catalogue is off (link
 *   previews); the catalogue's own pages exist only while it is on.
 * - Pages are `noindex` unless the catalogue is on, and so is a map that no admin
 *   listed (D-208); a private or unknown item
 *   gets the generic page, always `noindex`.
 * - Every value is escaped. Each page is one query; the setting is cached.
 */
import type { Hono } from "hono";
import { PRODUCT_NAME } from "../brand.js";
import { plainText } from "./plain.js";
import type { CatalogueService, SitemapEntry } from "./service.js";
import { itemUrl, thumbnailUrl } from "./service.js";
import { type CatalogueLook, catalogueLook, type SettingsService } from "./settings.js";

/** The catalogue's title when the setting has none. */
export const DEFAULT_CATALOGUE_TITLE = "Explore";
/** The viewer page's own title (viewer.html). */
const GENERIC_TITLE = "Map";
/** Where viewer.html takes the tags. */
export const HEAD_MARKER = "<!--karta:head-->";
/** Where viewer.html takes what a map's page shows first. */
const OPENING_MARKER = "<!--karta:opening-->";
const MAX_DESCRIPTION = 300;

export interface PageDeps {
  catalogue: Pick<CatalogueService, "mapPage" | "layerPage" | "sitemap">;
  settings: Pick<SettingsService, "catalogue">;
  /** The public app URL, without a trailing slash. */
  publicAppUrl: string;
}

export interface HeadFields {
  title: string;
  description: string;
  /** Relative to the app URL. */
  path: string;
  /** Relative to the app URL; absent: no image. */
  image?: string | null | undefined;
  index: boolean;
  /** The catalogue's owner (D-199). */
  siteName?: string | null | undefined;
}

export interface ViewerPage {
  status: 200 | 404;
  /** Tags for the head; replaces the marker and the page's own `<title>`. */
  head: string;
  /** What the page shows until its scripts have come; absent: nothing. */
  opening?: string | undefined;
}

/** Text for HTML text and attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

/** Text for XML (the sitemap). */
export const escapeXml = escapeHtml;

/** A description in Markdown (D-201), or our own words without one, for a page's head. */
const described = (description: string | null, otherwise: string): string =>
  summary((description && plainText(description)) || otherwise);

/** One line, at most 300 characters. */
export function summary(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_DESCRIPTION ? `${line.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…` : line;
}

const NOINDEX = '<meta name="robots" content="noindex" />';

/** The title, description, Open Graph and Twitter card tags and the canonical link. */
export function headTags(fields: HeadFields, publicAppUrl: string): string {
  const url = `${publicAppUrl}${fields.path}`;
  const image = fields.image ? `${publicAppUrl}${fields.image}` : undefined;
  const attr = escapeHtml;
  const tags = [
    `<title>${escapeHtml(fields.title)}</title>`,
    `<meta name="description" content="${attr(fields.description)}" />`,
    `<meta property="og:type" content="website" />`,
    ...(fields.siteName
      ? [`<meta property="og:site_name" content="${attr(fields.siteName)}" />`]
      : []),
    `<meta property="og:title" content="${attr(fields.title)}" />`,
    `<meta property="og:description" content="${attr(fields.description)}" />`,
    `<meta property="og:url" content="${attr(url)}" />`,
    ...(image ? [`<meta property="og:image" content="${attr(image)}" />`] : []),
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}" />`,
    `<link rel="canonical" href="${attr(url)}" />`,
  ];
  if (!fields.index) tags.push(NOINDEX);
  return tags.join("\n    ");
}

/**
 * The catalogue's look for the page's script (D-199), so that no visit starts with
 * Karta's logo. Data, not a script. The page reads it by this name (explore/look.ts).
 */
export const lookTag = (look: CatalogueLook): string =>
  `<meta name="karta:look" content="${escapeHtml(JSON.stringify(look))}" />`;

/** The page for a private or unknown item: no details, never indexed. */
export const genericHead = (): string => `<title>${GENERIC_TITLE}</title>\n    ${NOINDEX}`;

/**
 * Puts the tags into the page: the page's own `<title>` goes, and the tags
 * take the marker's place (or go at the end of the head without one).
 */
export function injectHead(html: string, head: string): string {
  const withoutTitle = html.replace(/<title>[\s\S]*?<\/title>\s*/i, "");
  if (withoutTitle.includes(HEAD_MARKER)) return withoutTitle.replace(HEAD_MARKER, () => head);
  return withoutTitle.replace(/<\/head>/i, () => `  ${head}\n  </head>`);
}

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

/** Whether dark text reads badly on the colour. */
function isDark(color: string): boolean {
  const [r = 0, g = 0, b = 0] = (HEX.exec(color) ?? []).slice(1).map((c) => Number.parseInt(c, 16));
  return 0.299 * r + 0.587 * g + 0.114 * b < 140;
}

/**
 * What a map's page shows at once, while the viewer is on its way: the title, if the map is
 * public, on the colour that its author set behind the map (D-230). The viewer takes it away
 * (web/src/viewer/opening.ts). In the visitor's own fonts, with the colours of
 * web/src/brand/theme.css written out: no stylesheet is there yet.
 */
export function openingHtml(map?: { title: string; background?: string | null }): string {
  const behind = map?.background && HEX.test(map.background) ? map.background : "#fbf7ef";
  const [text, quiet] = isDark(behind) ? ["#f6f0e5", "#c7b9a5"] : ["#3b2a20", "#5a4636"];
  const title = map
    ? `<p style="margin:0;font-size:1.25rem;font-weight:600">${escapeHtml(map.title)}</p>`
    : "";
  return `<div id="karta-opening" role="status" style="position:fixed;inset:0;z-index:99;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.5rem;padding:1.5rem;text-align:center;line-height:1.5;overflow-wrap:anywhere;background:${behind};color:${text};font-family:ui-sans-serif,system-ui,sans-serif">${title}<p style="margin:0;font-size:.875rem;color:${quiet}">Loading map…</p></div>`;
}

export const injectOpening = (html: string, opening = ""): string =>
  html.replace(OPENING_MARKER, () => opening);

/** A path segment, decoded; undefined when it cannot be. */
function segment(text: string | undefined): string | undefined {
  if (!text) return undefined;
  try {
    const name = decodeURIComponent(text);
    // PostgreSQL has no NUL in text, so nothing is called that.
    return name.includes("\0") ? undefined : name;
  } catch {
    return undefined;
  }
}

/** The status and head tags of a viewer page, by its path (D-124). */
export function viewerPages(deps: PageDeps) {
  const appUrl = deps.publicAppUrl.replace(/\/+$/, "");
  const generic = (status: 200 | 404): ViewerPage => ({ status, head: genericHead() });

  return async function page(path: string): Promise<ViewerPage> {
    const parts = path.split("/").filter((p) => p !== "");
    const catalogue = await deps.settings.catalogue();
    const index = catalogue.enabled;
    const catalogueTitle = catalogue.title ?? DEFAULT_CATALOGUE_TITLE;

    if (parts[0] === "m") {
      const slug = segment(parts[1]);
      // /m and /m/ alone: the viewer's "not available" page.
      if (!slug) return generic(404);
      const map = await deps.catalogue.mapPage(slug);
      // A private or unknown map still loads in the viewer (a token may open it).
      if (!map) return { ...generic(200), opening: openingHtml() };
      const head = headTags(
        {
          title: map.title,
          description: described(map.description, `A map published with ${PRODUCT_NAME}.`),
          path: itemUrl("map", slug),
          image: thumbnailUrl(map.thumbnailId),
          index: index && map.listed,
        },
        appUrl,
      );
      return { status: 200, head, opening: openingHtml(map) };
    }

    // /explore…: only while the catalogue is on.
    if (!catalogue.enabled) return generic(404);
    const look = catalogueLook(catalogue);
    const { name: siteName, heroUrl } = look;
    const withLook = (head: string) => `${head}\n    ${lookTag(look)}`;
    if (parts.length === 1) {
      const head = headTags(
        {
          title:
            siteName && siteName !== catalogueTitle
              ? `${catalogueTitle} · ${siteName}`
              : catalogueTitle,
          siteName,
          image: heroUrl,
          description: summary(
            catalogue.intro ?? `Maps and layers published with ${PRODUCT_NAME}.`,
          ),
          path: "/explore",
          index,
        },
        appUrl,
      );
      return { status: 200, head: withLook(head) };
    }
    const slug = parts[1] === "layers" && parts.length === 3 ? segment(parts[2]) : undefined;
    const layer = slug ? await deps.catalogue.layerPage(slug) : undefined;
    if (!slug || !layer) return { status: 404, head: withLook(genericHead()) };
    const head = headTags(
      {
        title: `${layer.title} · ${siteName ?? catalogueTitle}`,
        siteName,
        description: described(layer.description, `A layer published with ${PRODUCT_NAME}.`),
        path: itemUrl("layer", slug),
        image: thumbnailUrl(layer.thumbnailId) ?? heroUrl,
        index,
      },
      appUrl,
    );
    return { status: 200, head: withLook(head) };
  };
}

export type ViewerPageResolver = ReturnType<typeof viewerPages>;

/** robots.txt: the catalogue's pages and what they need while it is on; nothing otherwise. */
export function robotsTxt(enabled: boolean, publicAppUrl: string): string {
  if (!enabled) return "User-agent: *\nDisallow: /\n";
  return [
    "User-agent: *",
    "Allow: /explore",
    "Allow: /m/",
    // What the pages need to render and preview: scripts, the catalogue's API, thumbnails.
    "Allow: /assets/",
    "Allow: /pub/catalogue",
    "Allow: /pub/thumbnails/",
    "Disallow: /",
    "",
    `Sitemap: ${publicAppUrl}/sitemap.xml`,
    "",
  ].join("\n");
}

/** sitemap.xml: `/explore`, then each listed layer and public map; empty while off. */
export function sitemapXml(entries: SitemapEntry[] | null, publicAppUrl: string): string {
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const open = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">';
  if (entries === null) return `${head}${open}</urlset>\n`;
  const url = (path: string, lastmod: string | undefined) =>
    `  <url><loc>${escapeXml(`${publicAppUrl}${path}`)}</loc>${
      lastmod ? `<lastmod>${escapeXml(lastmod)}</lastmod>` : ""
    }</url>`;
  const newest = entries.reduce<string | undefined>(
    (max, e) => (max === undefined || e.updatedAt > max ? e.updatedAt : max),
    undefined,
  );
  const lines = [
    url("/explore", newest),
    ...entries.map((e) => url(itemUrl(e.type, e.slug), e.updatedAt)),
  ];
  return `${head}${open}\n${lines.join("\n")}\n</urlset>\n`;
}

/**
 * `/robots.txt` and `/sitemap.xml` (D-124), for the roles that serve the SPA.
 * Mounted before the SPA fallback, and in development too.
 */
export function mountRootFiles(app: Hono, deps: PageDeps): void {
  const appUrl = deps.publicAppUrl.replace(/\/+$/, "");
  const cache = "public, max-age=300";
  app.get("/robots.txt", async (c) => {
    const { enabled } = await deps.settings.catalogue();
    c.header("Cache-Control", cache);
    return c.text(robotsTxt(enabled, appUrl));
  });
  app.get("/sitemap.xml", async (c) => {
    const { enabled } = await deps.settings.catalogue();
    const entries = enabled ? await deps.catalogue.sitemap() : null;
    c.header("Cache-Control", cache);
    return c.body(sitemapXml(entries, appUrl), 200, {
      "Content-Type": "application/xml; charset=utf-8",
    });
  });
}
