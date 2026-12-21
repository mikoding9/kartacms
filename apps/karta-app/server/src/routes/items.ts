import type { RowRule } from "@karta/job-types/row-rule";
import { type Context, Hono } from "hono";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import type { CachedLayer, CatalogSnapshot } from "../catalog/cache.js";
import { CRS84, parseCrs } from "../data/crs.js";
import { decodeCursor } from "../data/cursor.js";
import { containsRule, equalityRule, ParamError } from "../data/params.js";
import { type FeatureQuery, featureIdOf } from "../data/query.js";
import type { DataService } from "../data/service.js";
import { isFeatureCollection } from "../ogc/features.js";
import type { RouteDoc } from "../openapi/types.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";

export const ITEMS_DEFAULT_LIMIT = 50;
export const ITEMS_MAX_LIMIT = 200;

export interface ItemRoutesDeps {
  /** Without it, no layer has items: 404 (fail closed). */
  data?: Pick<DataService, "items" | "count" | "estimateCount"> | undefined;
  /** The catalog, for the layer and who reads it, as on the tile path (D-087). */
  catalog?: { current(): Promise<CatalogSnapshot> } | undefined;
  now?: (() => Date) | undefined;
}

class QueryError extends Error {
  constructor(
    message: string,
    readonly code = "invalid_query",
  ) {
    super(message);
  }
}

const notFound = (c: Context, id: string) =>
  c.json({ error: "not_found", message: `No layer with id ${id}.` }, 404);

/**
 * The filters of the item API: `eq.<attr>=` and `contains.<attr>=` (D-090),
 * plus `limit` and `cursor` where `paging` is set. Anything else is refused.
 */
function parseFilters(layer: CachedLayer, search: URLSearchParams, paging: boolean): RowRule[] {
  const filters: RowRule[] = [];
  for (const name of new Set(search.keys())) {
    const values = search.getAll(name);
    if (values.length > 1) throw new QueryError(`The parameter ${name} is given more than once.`);
    const value = values[0] ?? "";
    if (paging && (name === "limit" || name === "cursor")) continue;
    try {
      if (name.startsWith("eq.")) filters.push(equalityRule(layer, name.slice(3), value));
      else if (name.startsWith("contains.")) {
        filters.push(containsRule(layer, name.slice(9), value));
      } else throw new QueryError(`Unknown parameter ${name}.`);
    } catch (e) {
      if (e instanceof ParamError) throw new QueryError(e.message);
      throw e;
    }
  }
  return filters;
}

function parseLimit(text: string | null): number {
  if (text === null) return ITEMS_DEFAULT_LIMIT;
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > ITEMS_MAX_LIMIT) {
    throw new QueryError(`limit must be a whole number from 1 to ${ITEMS_MAX_LIMIT}.`);
  }
  return n;
}

/**
 * The item API (D-090): the rows of a layer for the admin panel's data table,
 * through the same data service as OGC API Features (D-087). Open to any
 * signed-in user who can read the layer; the role's row rule applies, judged
 * as the tile path judges a token for that role.
 */
export function itemRoutes(deps: ItemRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  const now = deps.now ?? (() => new Date());

  /** The layer and the user's row rule, or undefined when unreadable or without features. */
  async function readable(
    user: CurrentUser,
    id: string,
  ): Promise<{ layer: CachedLayer; rowFilter: RowRule | null } | undefined> {
    if (!deps.catalog || !deps.data) return undefined;
    const snapshot = await deps.catalog.current();
    const layer = snapshot.layersById.get(id);
    if (!layer || !isFeatureCollection(layer)) return undefined;
    const caller: TileCaller = {
      kind: "token",
      claims: { sub: user.id, role: user.roleId, admin: user.isAdmin },
      expiresAt: new Date(now().getTime() + 60_000),
    };
    const access = layerAccess(caller, layer, undefined, snapshot);
    return access.read ? { layer, rowFilter: access.rowFilter } : undefined;
  }

  const crs = parseCrs(CRS84);

  function query(
    layer: CachedLayer,
    rowFilter: RowRule | null,
    search: URLSearchParams,
    paging: boolean,
  ): FeatureQuery {
    if (!crs) throw new Error("CRS84 does not parse.");
    const filters = parseFilters(layer, search, paging);
    const q: FeatureQuery = {
      layer,
      rowFilter,
      filters,
      limit: paging ? parseLimit(search.get("limit")) : ITEMS_MAX_LIMIT,
      crs,
    };
    const cursorText = search.get("cursor");
    if (paging && cursorText !== null) {
      const cursor = decodeCursor(cursorText);
      if (!cursor) throw new QueryError("The cursor is not valid.", "invalid_cursor");
      q.cursor = cursor;
    }
    return q;
  }

  const bad = (c: Context, e: unknown) => {
    if (e instanceof QueryError) return c.json({ error: e.code, message: e.message }, 400);
    if (e instanceof ParamError) {
      const code = e.code === "invalid_parameter" ? "invalid_query" : e.code;
      return c.json({ error: code, message: e.message }, 400);
    }
    throw e;
  };

  routes.get("/layers/:id/items", async (c) => {
    const id = c.req.param("id");
    const read = await readable(c.var.user, id);
    if (!read || !deps.data) return notFound(c, id);
    const data = deps.data;
    try {
      const q = query(read.layer, read.rowFilter, new URL(c.req.url).searchParams, true);
      const started = performance.now();
      const [page, estimatedCount] = await Promise.all([
        data.items(q),
        data.estimateCount(read.layer),
      ]);
      return c.json({
        rows: page.rows,
        next: page.next ?? null,
        prev: page.prev ?? null,
        estimatedCount,
        featureId: featureIdOf(read.layer) ?? null,
        elapsedMs: Math.round(performance.now() - started),
      });
    } catch (e) {
      return bad(c, e);
    }
  });

  routes.get("/layers/:id/items/count", async (c) => {
    const id = c.req.param("id");
    const read = await readable(c.var.user, id);
    if (!read || !deps.data) return notFound(c, id);
    const data = deps.data;
    try {
      const q = query(read.layer, read.rowFilter, new URL(c.req.url).searchParams, false);
      const started = performance.now();
      const count = await data.count(q);
      return c.json({ count, elapsedMs: Math.round(performance.now() - started) });
    } catch (e) {
      return bad(c, e);
    }
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const itemDocs: RouteDoc[] = [];
