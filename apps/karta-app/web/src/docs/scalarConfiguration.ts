/**
 * The Scalar configuration of the API reference page (/docs/api, D-108), apart
 * from the component so the tests can check it without rendering Scalar.
 *
 * Checked against @scalar/api-reference-react 0.9.107 (@scalar/api-reference 1.89,
 * @scalar/types 0.37). The package changes often: re-read its configuration
 * schema (`@scalar/types/dist/api-reference/*.js`) when upgrading. Keys set, and why:
 *
 * - `sources`: the three documents, in the contract's order, each with a slug, so
 *   Scalar's own document switch keeps the choice in the URL (`#ogc/…`, or `?api=ogc`).
 *   `default` marks the one `?doc=` asks for.
 * - `proxyUrl`: left unset. The reference runs the API client in its "modal"
 *   layout, whose default proxy is none (only the "web" layout of the standalone
 *   client defaults to proxy.scalar.com), so "Try it" calls this deployment directly.
 * - `withDefaultFonts: false`: Scalar no longer loads web fonts and calls this
 *   option deprecated, but it is set in case that ever changes. Fonts come from
 *   `customCss`, the panel's system stacks.
 * - `telemetry: false`: PostHog only loads through a plugin we don't add; this
 *   keeps it off if one ever is.
 * - `forceDarkModeState: "light"`, `darkMode: false`, `hideDarkModeToggle: true`:
 *   the panel is light-only. The forced state also ignores a saved `colorMode`
 *   in local storage and the system preference.
 * - `theme: "default"` plus `customCss`: the default preset, with its colour and
 *   font variables replaced by the panel's (Tailwind gray and blue-600). The
 *   preset sits in `@layer scalar-theme`; `customCss` is unlayered, so it wins.
 * - `showDeveloperTools: "never"`: hides the localhost toolbar, with its Share,
 *   Deploy, Register and "Generate SDK" actions (they talk to scalar.com).
 * - `agent: { disabled: true }` (top level and per source): Agent Scalar is on by
 *   default on localhost and calls api.scalar.com.
 * - `mcp: { disabled: true }`: no MCP button in the sidebar or the "Open in" menu.
 * - `hideOpenInAiLinks: true`: no "Open in ChatGPT/Claude/…" links.
 * - `hideClientButton: true`: the "Open API Client" buttons (in the sidebar and
 *   in the request window) are links to client.scalar.com that hand it this
 *   document's URL. "Try it" (the "Test request" window) stays; it runs here.
 * - `persistAuth: false`: a tile token lives only as long as the page.
 * - `customFetch`: `fetch` with `credentials: "same-origin"`, for the documents
 *   and "Try it", so the session cookie goes with Admin API requests (it is also
 *   the browser default; this makes it explicit).
 * - `authentication` per source: when the page has a tile token, it is the
 *   prefilled bearer token of the OGC (`bearerToken`) and public delivery
 *   (`tileToken`) documents.
 *
 * Left as Scalar has them: "Test request" (the local API client, i.e. "Try it"),
 * the document download, search, and the "Powered by Scalar" link (a plain
 * link; nothing is loaded from it).
 *
 * Not a configuration key: on a page served from localhost with a port (the dev
 * server), Scalar opens an "API hosting beta" invitation with an e-mail form
 * posting to app.loops.so. No option turns it off; the page marks it as seen
 * (see ApiReferencePage.tsx).
 */
import type {
  AnyApiReferenceConfiguration,
  ApiReferenceConfigurationWithMultipleSources,
} from "@scalar/api-reference-react";

export type ApiDocumentSlug = "admin" | "ogc" | "pub";

export interface ApiDocument {
  slug: ApiDocumentSlug;
  title: string;
  url: string;
  /** The bearer security scheme that a tile token fills in, if the document has one. */
  tokenScheme?: string;
}

/** The documents, in the order of the switch. Scheme names are those of the server's documents. */
export const API_DOCUMENTS: readonly ApiDocument[] = [
  { slug: "admin", title: "Admin API", url: "/api/openapi.json" },
  { slug: "ogc", title: "OGC API", url: "/ogc/api", tokenScheme: "bearerToken" },
  { slug: "pub", title: "Public delivery", url: "/pub/openapi.json", tokenScheme: "tileToken" },
];

/** The document `?doc=` names, or undefined when it names none. */
export function documentFromSearch(search: string): ApiDocumentSlug | undefined {
  const doc = new URLSearchParams(search).get("doc");
  return API_DOCUMENTS.find((document) => document.slug === doc)?.slug;
}

// The panel's colours: Tailwind's gray and blue scales (src/index.css uses Tailwind's defaults).
const GRAY_50 = "oklch(98.5% 0.002 247.839)";
const GRAY_100 = "oklch(96.7% 0.003 264.542)";
const GRAY_200 = "oklch(92.8% 0.006 264.531)";
const GRAY_300 = "oklch(87.2% 0.01 258.338)";
const GRAY_500 = "oklch(55.1% 0.027 264.364)";
const GRAY_600 = "oklch(44.6% 0.03 256.802)";
const GRAY_700 = "oklch(37.3% 0.034 259.733)";
const GRAY_900 = "oklch(21% 0.034 264.665)";
const BLUE_50 = "oklch(97% 0.014 254.604)";
const BLUE_600 = "oklch(54.6% 0.245 262.881)";
const BLUE_700 = "oklch(48.8% 0.243 264.376)";

// Tailwind's default font stacks, which the panel uses.
const FONT_SANS =
  'ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"';
const FONT_MONO =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

/** Scalar's light-mode variables set to the panel's colours and fonts. */
export const PANEL_THEME_CSS = `
.light-mode {
  --scalar-font: ${FONT_SANS};
  --scalar-font-code: ${FONT_MONO};
  --scalar-radius: 6px;
  --scalar-color-1: ${GRAY_900};
  --scalar-color-2: ${GRAY_600};
  --scalar-color-3: ${GRAY_500};
  --scalar-color-accent: ${BLUE_600};
  --scalar-background-1: #fff;
  --scalar-background-2: ${GRAY_50};
  --scalar-background-3: ${GRAY_100};
  --scalar-background-accent: ${BLUE_50};
  --scalar-border-color: ${GRAY_200};
  --scalar-button-1: ${BLUE_600};
  --scalar-button-1-hover: ${BLUE_700};
  --scalar-button-1-color: #fff;
  --scalar-sidebar-background-1: ${GRAY_100};
  --scalar-sidebar-color-1: ${GRAY_900};
  --scalar-sidebar-color-2: ${GRAY_700};
  --scalar-sidebar-color-active: ${BLUE_700};
  --scalar-sidebar-border-color: ${GRAY_200};
  --scalar-sidebar-item-hover-background: ${GRAY_200};
  --scalar-sidebar-item-hover-color: ${GRAY_900};
  --scalar-sidebar-item-active-background: #fff;
  --scalar-sidebar-search-background: #fff;
  --scalar-sidebar-search-border-color: ${GRAY_300};
  --scalar-sidebar-search-color: ${GRAY_500};
}
`;

/** `fetch` that sends the session cookie to this origin only. */
export const sameOriginFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, credentials: "same-origin" });

export interface ConfigurationOptions {
  /** The document to open first (`?doc=`); Scalar's own `#slug/…` or `?api=` still win. */
  initial?: ApiDocumentSlug | undefined;
  /** A tile token to prefill as the bearer token of the OGC and public documents. */
  tileToken?: string | undefined;
}

type Configuration = Partial<ApiReferenceConfigurationWithMultipleSources>;

export function scalarConfiguration(options: ConfigurationOptions = {}): Configuration {
  const configuration: Configuration = {
    sources: API_DOCUMENTS.map((document) => ({
      title: document.title,
      slug: document.slug,
      url: document.url,
      default: document.slug === (options.initial ?? "admin"),
      agent: { disabled: true },
      ...(options.tileToken && document.tokenScheme
        ? {
            authentication: {
              preferredSecurityScheme: document.tokenScheme,
              securitySchemes: { [document.tokenScheme]: { token: options.tileToken } },
            },
          }
        : {}),
    })),
    withDefaultFonts: false,
    telemetry: false,
    darkMode: false,
    forceDarkModeState: "light",
    hideDarkModeToggle: true,
    theme: "default",
    customCss: PANEL_THEME_CSS,
    showDeveloperTools: "never",
    agent: { disabled: true },
    mcp: { disabled: true },
    hideOpenInAiLinks: true,
    hideClientButton: true,
    persistAuth: false,
    customFetch: sameOriginFetch,
  };
  return configuration satisfies AnyApiReferenceConfiguration;
}
