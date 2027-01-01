/** Shared test helpers: a fetch stub with routes, a render with router + SWR, and fixtures. */
import { type Matcher, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { fetcher } from "../api/client.ts";
import type { CurrentUser, Layer, MapSummary } from "../api/types.ts";
import { Toaster } from "../ui/toast.tsx";

/** What a route answers: a JSON reply (status defaults to 200) or a network failure. */
export type StubReply = { status?: number; body?: unknown } | "network";

/** A request as the stub saw it. `path` is the pathname without the query. */
export interface StubRequest {
  url: string;
  path: string;
  method: string;
  body: unknown;
}

export type StubHandler = (request: StubRequest) => StubReply;
export type StubRoutes = Record<string, StubReply | StubHandler>;

/**
 * Stubs global `fetch` with routes keyed "METHOD /path", matched on the pathname (query ignored).
 * A handler route is called for each request. A "network" reply rejects like a failed fetch.
 * Unknown requests answer 599 `unexpected_request`, so a missing route is obvious.
 */
export function stubFetch(routes: StubRoutes) {
  const calls: StubRequest[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const path = new URL(url, "http://localhost").pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    const request: StubRequest = { url, path, method, body };
    calls.push(request);
    const route = routes[`${method} ${path}`];
    const reply: StubReply =
      typeof route === "function"
        ? route(request)
        : (route ?? {
            status: 599,
            body: { error: "unexpected_request", message: `${method} ${path}` },
          });
    if (reply === "network") throw new TypeError("Failed to fetch");
    const status = reply.status ?? 200;
    return new Response(
      status === 204 || reply.body === undefined ? null : JSON.stringify(reply.body),
      { status, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

/**
 * `GET /api/maps` as the server answers it (D-226): the search, the filters, the
 * sort and the page of the request, over `maps`, for the person `me`. `maps`
 * can be a function, for a list that changes during a test.
 */
export function mapsList(maps: MapSummary[] | (() => MapSummary[]), me = "u1"): StubHandler {
  return ({ url }) => {
    const query = new URL(url, "http://localhost").searchParams;
    const q = query.get("q")?.toLowerCase();
    const flag = (name: string) => (query.has(name) ? query.get(name) === "true" : undefined);
    const matches = (typeof maps === "function" ? maps() : maps).filter(
      (map) =>
        (!query.has("owner") || (map.owner?.id === me) === (query.get("owner") === "me")) &&
        (!query.has("visibility") || map.visibility === query.get("visibility")) &&
        (flag("listed") === undefined || (map.listed ?? true) === flag("listed")) &&
        (flag("editable") === undefined || map.canEdit === flag("editable")) &&
        (!q ||
          [map.title, map.description ?? "", ...map.keywords].some((text) =>
            text.toLowerCase().includes(q),
          )),
    );
    const sort = query.get("sort") ?? "-updated";
    const field = sort.replace(/^-/, "");
    const key = (map: MapSummary) =>
      field === "title"
        ? map.title.toLowerCase()
        : field === "layers"
          ? map.layerCount
          : field === "owner"
            ? (map.owner?.name ?? "").toLowerCase()
            : field === "created"
              ? map.createdAt
              : map.updatedAt;
    const sign = sort.startsWith("-") ? -1 : 1;
    // Equal keys stay as they came, whichever way the sort goes.
    const sorted = query.has("sort")
      ? matches
          .map((map, index) => ({ map, index }))
          .sort(
            (a, b) =>
              sign * (key(a.map) < key(b.map) ? -1 : key(a.map) > key(b.map) ? 1 : 0) ||
              a.index - b.index,
          )
          .map((entry) => entry.map)
      : matches;
    const offset = Number(query.get("offset") ?? 0);
    const limit = query.has("limit") ? Number(query.get("limit")) : sorted.length;
    return { body: { maps: sorted.slice(offset, offset + limit), total: matches.length } };
  };
}

/**
 * Renders `ui` at `path` with a fresh SWR cache and the toaster, so action
 * results can be found in their toasts. `location.history` records navigation.
 * Pass `toaster: false` when `ui` brings its own (the app shell).
 */
export function renderAt(
  path: string,
  ui: ReactNode,
  { toaster = true }: { toaster?: boolean } = {},
) {
  const location = memoryLocation({ path, record: true });
  const current = () => location.history[location.history.length - 1];
  const result = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, fetcher }}>
      <Router hook={location.hook} searchHook={location.searchHook}>
        {ui}
        {toaster && <Toaster />}
      </Router>
    </SWRConfig>,
  );
  return { ...result, location, current };
}

/**
 * Finds a toast by its text, inside the toaster's "Notifications" region. An
 * error toast is also copied into a hidden live region for screen readers, so
 * a plain `findByText` would see it twice.
 */
export async function findToast(text: Matcher) {
  const region = await screen.findByRole("region", { name: "Notifications" });
  return within(region).findByText(text);
}

export const ADMIN: CurrentUser = {
  id: "u1",
  email: "ada@example.org",
  name: "Ada Admin",
  role: "admin",
  abilities: ["administer", "manage_layers", "edit_features"],
  teams: [],
  listsAll: false,
  mustChangePassword: false,
  key: null,
};

/** A Publisher in one team, Field; whether they manage a layer is in the layer's answer. */
export const PUBLISHER: CurrentUser = {
  id: "u3",
  email: "pat@example.org",
  name: "Pat Publisher",
  role: "publisher",
  abilities: ["manage_layers", "edit_features"],
  teams: [{ id: "t-field", name: "Field" }],
  listsAll: false,
  mustChangePassword: false,
  key: null,
};

export const EDITOR: CurrentUser = {
  id: "u2",
  email: "ed@example.org",
  name: "Ed Editor",
  role: "editor",
  abilities: ["edit_features"],
  teams: [{ id: "t-field", name: "Field" }],
  listsAll: false,
  mustChangePassword: false,
  key: null,
};

export const VIEWER: CurrentUser = {
  id: "u4",
  email: "vi@example.org",
  name: "Vi Viewer",
  role: "viewer",
  abilities: [],
  teams: [{ id: "t-field", name: "Field" }],
  listsAll: false,
  mustChangePassword: false,
  key: null,
};

/** What the layer's answer says to someone who doesn't manage it (D-169, D-170). */
export const UNMANAGED = { canManage: false, canMakePublic: false } as const;

/** A registered table's layer, as an admin gets it. */
export function makeLayer(overrides: Partial<Layer> = {}): Layer {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "country-borders",
    kind: "vector",
    sourceType: "postgis_table",
    sourceSchema: "public",
    sourceTable: "country_borders",
    geometryColumn: "geom",
    geometryType: "MultiPolygon",
    srid: 4326,
    primaryKey: "id",
    attributes: [
      { name: "id", type: "integer" },
      { name: "name", type: "text" },
    ],
    mode: "live",
    cacheMaxAgeSeconds: null,
    currentBuildId: null,
    revision: 3,
    visibility: "private",
    listed: false,
    keywords: [],
    contact: null,
    thumbnailUrl: null,
    fields: [],
    popupTitle: null,
    featureIdColumn: null,
    timeAttribute: null,
    searchAttributes: [],
    effectiveFeatureId: null,
    attachments: { enabled: false, private: false },
    raster: null,
    access: null,
    editBlock: null,
    hasRowRules: false,
    canExport: true,
    canEdit: false,
    dataSize: null,
    hasRecipe: false,
    title: "Country borders",
    description: null,
    attribution: null,
    licence: null,
    extent: [-180, -90, 180, 90],
    minZoom: 0,
    maxZoom: 14,
    defaultStyleId: null,
    uploadId: null,
    // As an uploaded layer's: a test of a registered table's says what it allows.
    editing: { add: true, delete: true, shape: true, readOnlyFields: [] },
    canManage: true,
    canMakePublic: true,
    canDownloadOriginal: false,
    managedBy: [],
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

let tokenCounter = 0;

/** A route for POST /api/tile-tokens answering token-1, token-2, … valid for `expiresIn` s. */
export function tokenRoute(expiresIn = 300): StubHandler {
  return () => {
    tokenCounter += 1;
    return {
      body: {
        token: `token-${tokenCounter}`,
        expiresIn,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
      },
    };
  };
}

export function resetTokenCounter() {
  tokenCounter = 0;
}
