import type { RowRule } from "@karta/job-types/row-rule";
import { type Context, Hono } from "hono";
import { z } from "zod";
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
  c.json({ error: "layer_not_found", message: `No layer with id ${id}.` }, 404);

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
      // The table's own statistics count every row: not for a caller under a row rule (D-113).
      const [page, estimatedCount] = await Promise.all([
        data.items(q),
        read.rowFilter === null ? data.estimateCount(read.layer) : null,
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

// --- OpenAPI (D-109) -----------------------------------------------------------------

/**
 * The named parameters of the item list, for the description only: the
 * handler reads the query itself (`parseFilters`, `parseLimit`), because the
 * filters' names (`eq.<attr>`, `contains.<attr>`) depend on the layer.
 */
const ItemsQuery = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(ITEMS_MAX_LIMIT)
    .optional()
    .meta({
      description: `Rows per page, 1 to ${ITEMS_MAX_LIMIT}; ${ITEMS_DEFAULT_LIMIT} by default.`,
    }),
  cursor: z.string().optional().meta({ description: "`next` or `prev` of an earlier page." }),
});

const FILTERS =
  "Filter with `eq.<attribute>=<value>` (equality) and `contains.<attribute>=<text>` (text attributes), each at most once; any other parameter is refused.";

const queryErrors = [
  {
    status: 400,
    code: "invalid_query",
    when: "An unknown or repeated parameter, an unknown attribute, or a value that does not fit its type.",
  },
] as const;
const notReadable = {
  status: 404,
  code: "layer_not_found",
  when: "No such layer, one the caller cannot read, or one without features (a raster or remote layer).",
} as const;

export const itemDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/layers/:id/items",
    operationId: "listLayerItems",
    tag: "Items",
    summary: "List a layer's rows",
    description: `A page of the layer's rows for the data table (D-090), through the same data service as OGC API Features (D-087). The caller's row rule applies. ${FILTERS}`,
    auth: "user",
    internal: true,
    params: { id: "The layer's id." },
    query: ItemsQuery,
    responses: {
      200: {
        description: "A page of rows.",
        schema: z.strictObject({
          rows: z.array(
            z.strictObject({
              id: z.union([z.string(), z.number()]).nullable().meta({
                description: "The feature id; null when the layer has none.",
              }),
              properties: z.record(z.string(), z.unknown()),
              geometryType: z.string().nullable(),
              bbox: z
                .tuple([z.number(), z.number(), z.number(), z.number()])
                .nullable()
                .meta({ description: "[west, south, east, north] in WGS84." }),
            }),
          ),
          next: z.string().nullable().meta({ description: "The cursor of the next page." }),
          prev: z.string().nullable().meta({ description: "The cursor of the previous page." }),
          estimatedCount: z.number().int().nullable().meta({
            description:
              "PostgreSQL's estimate of the table's rows, unfiltered; null if never analysed, and always null for a caller under a row rule, who must not learn how many rows the whole table has (D-113).",
          }),
          featureId: z.string().nullable().meta({ description: "The feature id column." }),
          elapsedMs: z.number().int(),
        }),
      },
    },
    errors: [
      ...queryErrors,
      { status: 400, code: "invalid_cursor", when: "The cursor is not valid for this layer." },
      {
        status: 400,
        code: "offset_too_large",
        when: "Paging went too deep in a layer without a feature id; narrow it with filters.",
      },
      notReadable,
    ],
  },
  {
    method: "get",
    path: "/layers/:id/items/count",
    operationId: "countLayerItems",
    tag: "Items",
    summary: "Count a layer's rows",
    description: `The exact count under the caller's row rule and the filters. ${FILTERS}`,
    auth: "user",
    internal: true,
    params: { id: "The layer's id." },
    responses: {
      200: {
        description: "The count.",
        schema: z.strictObject({ count: z.number().int(), elapsedMs: z.number().int() }),
      },
    },
    errors: [...queryErrors, notReadable],
  },
];
