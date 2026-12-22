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
 *   `customCss`, the panel's own (Inter).
 * - `telemetry: false`: PostHog only loads through a plugin we don't add; this
 *   keeps it off if one ever is.
 * - `forceDarkModeState` and `darkMode` from the panel's theme, `hideDarkModeToggle:
 *   true`: Scalar follows the panel (D-115) and has no toggle of its own. The
 *   forced state also ignores a saved `colorMode` in local storage.
 * - `theme: "default"` plus `customCss`: the default preset, with its colour and
 *   font variables pointing at the panel's CSS variables. The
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

/**
 * Scalar's variables set to the panel's theme (D-114, D-115). They read the
 * panel's CSS variables, so the API reference follows the brand and the light
 * or dark theme without values of its own.
 */
export const PANEL_THEME_CSS = `
.light-mode,
.dark-mode {
  --scalar-font: var(--font-sans);
  --scalar-font-code: var(--font-mono);
  --scalar-radius: 6px;
  --scalar-color-1: var(--color-neutral-900);
  --scalar-color-2: var(--color-neutral-600);
  --scalar-color-3: var(--color-neutral-500);
  --scalar-color-accent: var(--color-link);
  --scalar-background-1: var(--color-surface);
  --scalar-background-2: var(--color-neutral-50);
  --scalar-background-3: var(--color-neutral-100);
  --scalar-background-accent: var(--color-primary-50);
  --scalar-border-color: var(--color-neutral-200);
  --scalar-button-1: var(--color-primary-600);
  --scalar-button-1-hover: var(--color-primary-700);
  --scalar-button-1-color: var(--color-on-primary);
  --scalar-sidebar-background-1: var(--color-neutral-100);
  --scalar-sidebar-color-1: var(--color-neutral-900);
  --scalar-sidebar-color-2: var(--color-neutral-700);
  --scalar-sidebar-color-active: var(--color-link-strong);
  --scalar-sidebar-border-color: var(--color-neutral-200);
  --scalar-sidebar-item-hover-background: var(--color-neutral-200);
  --scalar-sidebar-item-hover-color: var(--color-neutral-900);
  --scalar-sidebar-item-active-background: var(--color-surface);
  --scalar-sidebar-search-background: var(--color-surface);
  --scalar-sidebar-search-border-color: var(--color-neutral-300);
  --scalar-sidebar-search-color: var(--color-neutral-500);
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
  /** The panel's theme in effect; Scalar is forced to it (D-115). Light by default. */
  theme?: "light" | "dark" | undefined;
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
    darkMode: options.theme === "dark",
    forceDarkModeState: options.theme ?? "light",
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
