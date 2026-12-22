import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { EDITOR, renderAt, resetTokenCounter, stubFetch, tokenRoute } from "../test/utils.tsx";
import { HOSTING_PROMPT_SEEN_KEY } from "./ApiReferencePage.tsx";
import {
  API_DOCUMENTS,
  documentFromSearch,
  sameOriginFetch,
  scalarConfiguration,
} from "./scalarConfiguration.ts";

type Configuration = ReturnType<typeof scalarConfiguration>;

// Scalar is a Vue app that doesn't run in jsdom: a stand-in records the configuration.
const rendered = vi.hoisted(() => ({ configurations: [] as unknown[] }));
vi.mock("@scalar/api-reference-react", () => ({
  ApiReferenceReact: ({ configuration }: { configuration: unknown }) => {
    rendered.configurations.push(configuration);
    return <div data-testid="scalar" />;
  },
}));

const lastConfiguration = () => rendered.configurations.at(-1) as Configuration;
const source = (configuration: Configuration, slug: string) =>
  configuration.sources?.find((candidate) => candidate.slug === slug);

beforeEach(() => {
  rendered.configurations = [];
  resetTokenCounter();
});
afterEach(() => vi.unstubAllGlobals());

describe("API reference page", () => {
  it("renders at /docs/api without a session, outside the guard and the shell", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} } });
    const { current } = renderAt("/docs/api", <App />);
    expect(await screen.findByRole("heading", { name: "API reference" })).toBeInTheDocument();
    expect(screen.getByTestId("scalar")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Main" })).not.toBeInTheDocument();
    expect(await screen.findByText(/Public layers and maps need no token/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /tile token/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Back to the panel/ })).not.toBeInTheDocument();
    expect(current()).toBe("/docs/api");
  });

  it("attaches Scalar's stylesheet only while mounted, and keeps its hosting invitation closed", async () => {
    localStorage.removeItem(HOSTING_PROMPT_SEEN_KEY);
    stubFetch({ "GET /api/me": { status: 401, body: {} } });
    const { unmount } = renderAt("/docs/api", <App />);
    await screen.findByTestId("scalar");
    expect(document.head.querySelector('style[data-karta-scope="api-reference"]')).not.toBeNull();
    expect(localStorage.getItem(HOSTING_PROMPT_SEEN_KEY)).toBe("true");
    document.body.classList.add("light-mode");
    unmount();
    expect(document.head.querySelector('style[data-karta-scope="api-reference"]')).toBeNull();
    expect(document.body.classList.contains("light-mode")).toBe(false);
  });

  it("offers a tile token when signed in and prefills it for OGC and public delivery", async () => {
    const { calls } = stubFetch({
      "GET /api/me": { status: 200, body: { user: EDITOR } },
      "POST /api/tile-tokens": tokenRoute(300),
    });
    renderAt("/docs/api", <App />);
    expect(await screen.findByRole("link", { name: /Back to the panel/ })).toHaveAttribute(
      "href",
      "/",
    );
    expect(screen.queryByText(/need no token/)).not.toBeInTheDocument();
    expect(source(lastConfiguration(), "ogc")?.authentication).toBeUndefined();

    await userEvent.click(screen.getByRole("button", { name: "Use a tile token" }));

    await waitFor(() =>
      expect(source(lastConfiguration(), "ogc")?.authentication).toEqual({
        preferredSecurityScheme: "bearerToken",
        securitySchemes: { bearerToken: { token: "token-1" } },
      }),
    );
    expect(source(lastConfiguration(), "pub")?.authentication).toEqual({
      preferredSecurityScheme: "tileToken",
      securitySchemes: { tileToken: { token: "token-1" } },
    });
    expect(source(lastConfiguration(), "admin")?.authentication).toBeUndefined();
    expect(calls.find((call) => call.path === "/api/tile-tokens")).toMatchObject({
      method: "POST",
      body: {},
    });
    expect(screen.getByRole("status")).toHaveTextContent(/Tile token in use .* until/);
    expect(screen.getByRole("button", { name: "Use a new tile token" })).toBeInTheDocument();
  });

  it("opens the document ?doc= names", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} } });
    renderAt("/docs/api?doc=pub", <App />);
    await screen.findByTestId("scalar");
    const defaults = lastConfiguration().sources?.filter((candidate) => candidate.default);
    expect(defaults?.map((candidate) => candidate.slug)).toEqual(["pub"]);
  });
});

describe("scalarConfiguration", () => {
  it("lists the three documents in order, switchable by slug", () => {
    const configuration = scalarConfiguration();
    expect(configuration.sources?.map(({ title, slug, url }) => ({ title, slug, url }))).toEqual([
      { title: "Admin API", slug: "admin", url: "/api/openapi.json" },
      { title: "OGC API", slug: "ogc", url: "/ogc/api" },
      { title: "Public delivery", slug: "pub", url: "/pub/openapi.json" },
    ]);
    expect(configuration.sources?.find((candidate) => candidate.default)?.slug).toBe("admin");
    expect(scalarConfiguration({ initial: "ogc" }).sources?.[1]?.default).toBe(true);
  });

  it("reads ?doc= and ignores what isn't a document", () => {
    expect(documentFromSearch("doc=ogc")).toBe("ogc");
    expect(documentFromSearch("?doc=pub")).toBe("pub");
    expect(documentFromSearch("doc=other")).toBeUndefined();
    expect(documentFromSearch("")).toBeUndefined();
    expect(API_DOCUMENTS.map((document) => document.slug)).toEqual(["admin", "ogc", "pub"]);
  });

  it("loads nothing from outside the deployment (D-108)", () => {
    const configuration = scalarConfiguration({ tileToken: "t" });
    expect(configuration.proxyUrl).toBeUndefined();
    expect("proxy" in configuration).toBe(false);
    expect(configuration.withDefaultFonts).toBe(false);
    expect(configuration.telemetry).toBe(false);
    expect(configuration.showDeveloperTools).toBe("never");
    expect(configuration.agent).toEqual({ disabled: true });
    for (const candidate of configuration.sources ?? []) {
      expect(candidate.agent).toEqual({ disabled: true });
    }
    expect(configuration.mcp).toEqual({ disabled: true });
    expect(configuration.hideOpenInAiLinks).toBe(true);
    expect(configuration.hideClientButton).toBe(true);
    expect(configuration.persistAuth).toBe(false);
    expect(configuration.plugins).toBeUndefined();
    expect(configuration.customCss).not.toMatch(/url\(|@import|https?:/);
  });

  it("follows the panel's theme, without a toggle of its own, in the panel's colours", () => {
    const light = scalarConfiguration();
    expect(light.forceDarkModeState).toBe("light");
    expect(light.darkMode).toBe(false);
    expect(light.hideDarkModeToggle).toBe(true);
    const dark = scalarConfiguration({ theme: "dark" });
    expect(dark.forceDarkModeState).toBe("dark");
    expect(dark.darkMode).toBe(true);
    expect(dark.hideDarkModeToggle).toBe(true);
    // Both modes read the panel's own variables, so the theme switch carries over.
    expect(light.customCss).toContain(".dark-mode");
    expect(light.customCss).toContain("--scalar-color-accent: var(--color-link)");
    expect(light.customCss).toContain("--scalar-font: var(--font-sans)");
  });

  it("sends the session cookie to this origin only", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    expect(scalarConfiguration().customFetch).toBe(sameOriginFetch);
    await sameOriginFetch("/api/me", { method: "GET", credentials: "omit" });
    expect(fetchMock).toHaveBeenCalledWith("/api/me", {
      method: "GET",
      credentials: "same-origin",
    });
  });
});
