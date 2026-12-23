import type { RowRule } from "@karta/job-types/row-rule";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import type { CachedLayer, CatalogSnapshot } from "../catalog/cache.js";
import { CRS84, type ParsedCrs, parseCrs } from "../data/crs.js";
import { decodeCursor } from "../data/cursor.js";
import { parseIfMatch } from "../data/edit-input.js";
import { containsRule, equalityRule, ParamError } from "../data/params.js";
import { type EditScope, type FeatureQuery, featureIdOf } from "../data/query.js";
import type { DataService } from "../data/service.js";
import { parseSort } from "../data/sort.js";
import { type FeatureEditService, itemNotFound } from "../data/write.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { parseFilter } from "../filters/parse.js";
import type { FilterLang, FilterNode } from "../filters/types.js";
import { isFeatureCollection } from "../ogc/features.js";
import { Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";

export const ITEMS_DEFAULT_LIMIT = 50;
export const ITEMS_MAX_LIMIT = 200;
export const EDITS_DEFAULT_LIMIT = 50;
export const EDITS_MAX_LIMIT = 100;

export interface ItemRoutesDeps {
  /** Without it, no layer has items: 404 (fail closed). */
  data?: Pick<DataService, "items" | "count" | "estimateCount" | "sorting"> | undefined;
  /** The catalog, for the layer and who reads it, as on the tile path (D-087). */
  catalog?: { current(): Promise<CatalogSnapshot> } | undefined;
  /** Feature editing and the edit log (D-125, D-128); without it, nothing can be edited. */
  edits?: FeatureEditService | undefined;
  now?: (() => Date) | undefined;
}

/** A GeoJSON geometry in WGS84; checked by the edit service (invalid_geometry). */
const GeometryInput = z.unknown().meta({
  description:
    "A GeoJSON geometry in WGS84 (longitude, latitude), or null for none. It is transformed to the table's SRID, made Multi when the column is, and checked with PostGIS.",
});

/** Attribute values by name; PostgreSQL coerces each to its column's type. */
const PropertiesInput = z.record(z.string(), z.unknown());

const InsertBody = z.strictObject({
  properties: PropertiesInput.optional().meta({
    description: "Attribute values by name. Attributes left out get the column's default.",
  }),
  geometry: GeometryInput.refine((v) => v !== undefined, "geometry is required; null for none."),
});

const PatchBody = z
  .strictObject({
    properties: PropertiesInput.optional().meta({
      description: "Only these attributes change.",
    }),
    geometry: GeometryInput.optional(),
  })
  .refine((b) => b.properties !== undefined || b.geometry !== undefined, {
    message: "Send properties, a geometry, or both.",
  });

const EditsQuery = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(EDITS_MAX_LIMIT)
    .optional()
    .meta({
      description: `Edits per page, 1 to ${EDITS_MAX_LIMIT}; ${EDITS_DEFAULT_LIMIT} by default.`,
    }),
  cursor: z.string().optional().meta({ description: "`next` of an earlier page." }),
});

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

/** `west,south,east,north` in longitude and latitude (D-153). */
export function parseBbox(text: string): [number, number, number, number] {
  const parts = text.split(",");
  const box = parts.map((part) => (part.trim() === "" ? Number.NaN : Number(part)));
  if (box.length !== 4 || !box.every(Number.isFinite)) {
    throw new QueryError(
      "bbox must be four numbers: west,south,east,north in longitude and latitude.",
    );
  }
  return box as [number, number, number, number];
}

/** Read by `query`, on both routes. */
const COMMON_PARAMETERS = new Set(["bbox", "filter", "filter-lang"]);
/** Read by `query`, on the list only. */
const PAGE_PARAMETERS = new Set(["limit", "cursor", "sort"]);
const FILTER_LANGS = ["cql2-text", "cql2-json", "rule"] as const satisfies FilterLang[];

function parseFilterLang(text: string | null): FilterLang {
  if (text === null) return "cql2-text";
  const lang = FILTER_LANGS.find((l) => l === text);
  if (!lang) throw new QueryError(`filter-lang must be one of ${FILTER_LANGS.join(", ")}.`);
  return lang;
}

/**
 * The filters of the item API: `eq.<attr>=` and `contains.<attr>=` (D-090) and
 * `filter` (D-163), always in CRS84. `bbox` is `query`'s (D-153), and so are
 * `limit`, `cursor` and `sort` where `paging` is set. Anything else is refused.
 */
function parseFilters(
  layer: CachedLayer,
  search: URLSearchParams,
  paging: boolean,
  crs: ParsedCrs,
): FilterNode[] {
  const filters: FilterNode[] = [];
  for (const name of new Set(search.keys())) {
    if (search.getAll(name).length > 1) {
      throw new QueryError(`The parameter ${name} is given more than once.`);
    }
    const value = search.get(name) ?? "";
    if (COMMON_PARAMETERS.has(name) || (paging && PAGE_PARAMETERS.has(name))) continue;
    if (name.startsWith("eq.")) filters.push(equalityRule(layer, name.slice(3), value));
    else if (name.startsWith("contains.")) filters.push(containsRule(layer, name.slice(9), value));
    else throw new QueryError(`Unknown parameter ${name}.`);
  }
  const lang = parseFilterLang(search.get("filter-lang"));
  const filter = search.get("filter");
  if (filter !== null) filters.push(parseFilter(layer, filter, { lang, crs }));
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
 * signed-in user who can read the layer; their teams' row rules apply, judged
 * as the tile path judges their token. Each row says whether they may edit it.
 */
export function itemRoutes(deps: ItemRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const now = deps.now ?? (() => new Date());

  /** The edit service, or 503 where it is not served. */
  function editing(): FeatureEditService {
    if (!deps.edits) throw new ApiError(503, "unavailable", "Editing is not served here.");
    return deps.edits;
  }

  /** The JSON body, parsed by `schema`; 400 invalid_body otherwise. */
  async function bodyOf<T extends z.ZodType>(
    c: Context,
    schema: T,
  ): Promise<{ data: z.infer<T>; raw: Record<string, unknown> }> {
    const raw: unknown = await c.req.json().catch(() => undefined);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
    }
    return { data: parsed.data, raw: raw as Record<string, unknown> };
  }

  /** The layer, the user's row rule and what they may edit, or undefined when unreadable or without features. */
  async function readable(
    user: CurrentUser,
    id: string,
  ): Promise<{ layer: CachedLayer; rowFilter: RowRule | null; editable: EditScope } | undefined> {
    if (!deps.catalog || !deps.data) return undefined;
    const snapshot = await deps.catalog.current();
    const layer = snapshot.layersById.get(id);
    if (!layer || !isFeatureCollection(layer)) return undefined;
    const caller: TileCaller = {
      kind: "token",
      claims: { sub: user.id, teams: user.teams.map((t) => t.id), admin: user.isAdmin },
      expiresAt: new Date(now().getTime() + 60_000),
    };
    const access = layerAccess(caller, layer, undefined, snapshot);
    if (!access.read) return undefined;
    const editable = deps.edits?.scope(user, layer, snapshot) ?? false;
    return { layer, rowFilter: access.rowFilter, editable };
  }

  const crs = parseCrs(CRS84);

  function query(
    layer: CachedLayer,
    rowFilter: RowRule | null,
    search: URLSearchParams,
    paging: boolean,
  ): FeatureQuery {
    if (!crs) throw new Error("CRS84 does not parse.");
    const filters = parseFilters(layer, search, paging, crs);
    const q: FeatureQuery = {
      layer,
      rowFilter,
      filters,
      limit: paging ? parseLimit(search.get("limit")) : ITEMS_MAX_LIMIT,
      crs,
    };
    const bboxText = search.get("bbox");
    if (bboxText !== null) q.bbox = { box: parseBbox(bboxText), crs };
    const sortText = search.get("sort");
    if (paging && sortText !== null) q.sort = parseSort(layer, sortText);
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
      q.editable = read.editable;
      const started = performance.now();
      // The table's own statistics count every row: not for a caller under a row rule (D-113).
      const [page, sorting, estimatedCount] = await Promise.all([
        data.items(q),
        data.sorting(read.layer),
        read.rowFilter === null ? data.estimateCount(read.layer) : null,
      ]);
      return c.json({
        rows: page.rows,
        next: page.next ?? null,
        prev: page.prev ?? null,
        estimatedCount,
        sorting,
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

  // After /count, so "count" is not taken for a feature id.
  routes.get("/layers/:id/items/:fid", async (c) => {
    const id = c.req.param("id");
    const fid = c.req.param("fid");
    const read = await readable(c.var.user, id);
    if (!read) return notFound(c, id);
    const item = await editing().item(read.layer, read.rowFilter, fid, read.editable);
    if (!item) throw itemNotFound(fid);
    return c.json({ item });
  });

  // Editing (D-125): open to any signed-in user; the service checks write.
  routes.post("/layers/:id/items", async (c) => {
    const { data } = await bodyOf(c, InsertBody);
    const result = await editing().insert(c.var.user, c.req.param("id"), {
      properties: data.properties,
      geometry: data.geometry,
    });
    return c.json(result, 201);
  });

  routes.patch("/layers/:id/items/:fid", async (c) => {
    const { data, raw } = await bodyOf(c, PatchBody);
    const result = await editing().update(
      c.var.user,
      c.req.param("id"),
      c.req.param("fid"),
      parseIfMatch(c.req.header("if-match")),
      {
        properties: data.properties,
        // Present, even as null, changes the geometry; absent leaves it.
        ...("geometry" in raw ? { geometry: raw.geometry } : {}),
      },
    );
    return c.json(result);
  });

  routes.delete("/layers/:id/items/:fid", async (c) => {
    const result = await editing().remove(
      c.var.user,
      c.req.param("id"),
      c.req.param("fid"),
      parseIfMatch(c.req.header("if-match")),
    );
    return c.json(result);
  });

  // The edit log (D-128): admins only.
  routes.get("/layers/:id/edits", async (c) => {
    if (!c.var.user.isAdmin) {
      return c.json({ error: "admin_required", message: "Only admins can see the edit log." }, 403);
    }
    const query = EditsQuery.safeParse(c.req.query());
    if (!query.success) {
      return c.json({ error: "invalid_query", message: z.prettifyError(query.error) }, 400);
    }
    return c.json(
      await editing().edits(c.req.param("id"), {
        limit: query.data.limit ?? EDITS_DEFAULT_LIMIT,
        cursor: query.data.cursor,
      }),
    );
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/**
 * The named parameters of the item list, for the description only: the
 * handler reads the query itself (`parseFilters`, `parseLimit`), because the
 * filters' names (`eq.<attr>`, `contains.<attr>`) depend on the layer.
 */
const FilterQuery = {
  bbox: z.string().optional().meta({
    description:
      "`west,south,east,north` in longitude and latitude: only rows whose geometry meets the box (D-153).",
  }),
  filter: z.string().optional().meta({
    description:
      "Only rows that match: CQL2 as text or JSON, or a row rule (D-084) as JSON, as `filter-lang` says (D-163). Coordinates are longitude and latitude.",
  }),
  "filter-lang": z
    .enum(FILTER_LANGS)
    .optional()
    .meta({ description: "The language of `filter`; `cql2-text` by default." }),
};

const CountQuery = z.object(FilterQuery);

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
  sort: z.string().optional().meta({
    description:
      "An attribute to sort by, `-` before it for descending, for example `-population` (D-164): one of `sorting.columns`. Nulls come last. Sorted pages go forward only.",
  }),
  ...FilterQuery,
});

const FILTERS =
  "Filter with `eq.<attribute>=<value>` (equality) and `contains.<attribute>=<text>` (text attributes), each at most once, with `filter` (D-163), and with `bbox=west,south,east,north` in longitude and latitude to keep the rows whose geometry meets that box (D-153). All of them must hold; any other parameter is refused.";

const queryErrors = [
  {
    status: 400,
    code: "invalid_query",
    when: "An unknown or repeated parameter, an unknown attribute, a value that does not fit its type, or a filter that does not parse or fit the layer.",
  },
] as const;
const notReadable = {
  status: 404,
  code: "layer_not_found",
  when: "No such layer, one the caller cannot read, or one without features (a raster or remote layer).",
} as const;

const Editable = z.boolean().meta({
  description:
    "Whether the caller may edit the feature (D-166): false outside the rows their teams with `write` allow, and for every row of a layer they can't edit.",
});

const ITEM_PARAMS = { id: "The layer's id.", fid: "The feature id." };

/** One feature for editing (`Item`, D-125). */
const ItemSchema = z.strictObject({
  id: z.union([z.string(), z.number()]).meta({ description: "The feature id." }),
  properties: z.record(z.string(), z.unknown()).meta({
    description: "The registered attributes, without the geometry column.",
  }),
  geometry: z.record(z.string(), z.unknown()).nullable().meta({
    description: "GeoJSON geometry in WGS84; null when the feature has none.",
  }),
  etag: z.string().meta({ description: "A hash of the whole row, for `If-Match`." }),
  editable: Editable,
});

const Saved = z.strictObject({
  item: ItemSchema,
  revision: z.number().int().meta({ description: "The layer's revision after the edit." }),
});

/** A feature in the edit log: GeoJSON in WGS84. */
const LoggedFeatureSchema = z.strictObject({
  type: z.literal("Feature"),
  id: z.union([z.string(), z.number()]),
  properties: z.record(z.string(), z.unknown()),
  geometry: z.record(z.string(), z.unknown()).nullable(),
});

const EditSchema = z.strictObject({
  id: Uuid,
  featureId: z.string().meta({ description: "The feature id, as text." }),
  action: z.enum(["insert", "update", "delete"]),
  user: z
    .strictObject({ id: Uuid, name: z.string(), email: z.string() })
    .nullable()
    .meta({ description: "Who saved it; null once that user is deleted." }),
  createdAt: Timestamp,
  before: LoggedFeatureSchema.nullable().meta({ description: "Null for an insert." }),
  after: LoggedFeatureSchema.nullable().meta({ description: "Null for a delete." }),
});

const AFTER_EDIT =
  "Each edit bumps the layer's revision and is logged. A cached layer's old tiles are no longer served; a published layer is rebuilt at its current build's maximum zoom (D-126).";

const writeErrors: ErrorDoc[] = [
  {
    status: 400,
    code: "invalid_body",
    when: "The body's shape, an unknown attribute, or an attempt to write the feature id or geometry column through `properties`.",
  },
  {
    status: 403,
    code: "write_required",
    when: "The caller is a viewer, or none of their teams has `write` on the layer.",
  },
  {
    status: 404,
    code: "layer_not_found",
    when: "No such layer, or one the caller cannot read.",
  },
  {
    status: 409,
    code: "not_editable",
    when: "The layer is not from an upload or has no feature id.",
  },
  {
    status: 409,
    code: "replace_active",
    when: "The layer's data is being replaced (a re-ingest is queued or running).",
  },
];

const matchErrors: ErrorDoc[] = [
  {
    status: 403,
    code: "row_not_editable",
    when: "The caller reads the feature, but it is outside the rows their teams with `write` allow (D-166).",
  },
  { status: 404, code: "item_not_found", when: "The id cannot be a feature id of this layer." },
  {
    status: 412,
    code: "edit_conflict",
    when: "The feature changed since the etag was read, or is gone. `current` holds it as it is now, or null when it is gone or outside the caller's row rule.",
  },
  { status: 428, code: "etag_required", when: "No `If-Match` header." },
];

const valueErrors: ErrorDoc[] = [
  {
    status: 400,
    code: "invalid_value",
    when: "PostgreSQL refused a value for its column (type, empty, length, uniqueness); `attribute` names it.",
  },
  {
    status: 400,
    code: "invalid_geometry",
    when: "The geometry is not valid GeoJSON, is outside WGS84's range, is of another family than the layer's, is missing where the layer needs one, or PostGIS finds it invalid; `reason` says which.",
  },
  {
    status: 403,
    code: "out_of_scope",
    when: "The new values are outside the rows the caller may edit.",
  },
];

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
              etag: z.string().meta({
                description:
                  "A hash of the whole row: send it in `If-Match` to change or delete the feature.",
              }),
              editable: Editable,
            }),
          ),
          next: z.string().nullable().meta({ description: "The cursor of the next page." }),
          prev: z
            .string()
            .nullable()
            .meta({ description: "The cursor of the previous page; null when sorted." }),
          estimatedCount: z.number().int().nullable().meta({
            description:
              "PostgreSQL's estimate of the table's rows, unfiltered; null if never analysed, and always null for a caller under a row rule, who must not learn how many rows the whole table has (D-113).",
          }),
          sorting: z
            .strictObject({
              columns: z.array(z.string()).meta({ description: "What can be sorted now." }),
              limited: z.enum(["no_feature_id", "too_large"]).nullable().meta({
                description:
                  "Why columns that have an order are missing: the layer has no feature id, or they have no index and the table is too large. Null when only types without an order are missing.",
              }),
            })
            .meta({ description: "Which columns `sort` takes (D-164)." }),
          featureId: z.string().nullable().meta({ description: "The feature id column." }),
          elapsedMs: z.number().int(),
        }),
      },
    },
    errors: [
      ...queryErrors,
      {
        status: 400,
        code: "invalid_cursor",
        when: "The cursor is not valid for this layer, or belongs to another `sort`.",
      },
      {
        status: 400,
        code: "sort_not_available",
        when: "The attribute cannot be sorted now (`sorting` says which can): its type has no order, the layer has no feature id, or it has no index and the table is too large; or the page ends at a value over 1,000 characters.",
      },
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
    query: CountQuery,
    responses: {
      200: {
        description: "The count.",
        schema: z.strictObject({ count: z.number().int(), elapsedMs: z.number().int() }),
      },
    },
    errors: [...queryErrors, notReadable],
  },
  {
    method: "get",
    path: "/layers/:id/items/:fid",
    operationId: "getLayerItem",
    tag: "Items",
    summary: "Get one feature",
    description:
      "One feature with its full geometry in WGS84 and its etag, under the caller's row rule.",
    auth: "user",
    internal: true,
    params: ITEM_PARAMS,
    responses: {
      200: { description: "The feature.", schema: z.strictObject({ item: ItemSchema }) },
    },
    errors: [
      notReadable,
      {
        status: 404,
        code: "item_not_found",
        when: "No feature with this id, one outside the caller's row rule, or a layer without a feature id.",
      },
    ],
  },
  {
    method: "post",
    path: "/layers/:id/items",
    operationId: "createLayerItem",
    tag: "Items",
    summary: "Add a feature",
    description: `Adds a feature to a layer loaded from an upload (D-125). The feature id comes from the table. Needs the Editor role or above and a team with \`write\` (admins always); the new feature must be inside the rows those teams allow. ${AFTER_EDIT}`,
    auth: "user",
    internal: true,
    params: { id: "The layer's id." },
    body: InsertBody,
    bodyExamples: {
      point: {
        properties: { name: "New school", capacity: 300 },
        geometry: { type: "Point", coordinates: [106.82, -6.2] },
      },
    },
    responses: {
      201: { description: "The new feature and the layer's new revision.", schema: Saved },
    },
    errors: [...writeErrors, ...valueErrors],
  },
  {
    method: "patch",
    path: "/layers/:id/items/:fid",
    operationId: "updateLayerItem",
    tag: "Items",
    summary: "Change a feature",
    description: `Changes the attributes sent, the geometry if sent, or both (D-125). Send the feature's etag in \`If-Match\`: the change is made only if the feature is unchanged since. ${AFTER_EDIT}`,
    auth: "user",
    internal: true,
    params: ITEM_PARAMS,
    body: PatchBody,
    bodyExamples: { attributes: { properties: { capacity: 320 } } },
    responses: {
      200: { description: "The feature and the layer's new revision.", schema: Saved },
    },
    errors: [...writeErrors, ...matchErrors, ...valueErrors],
  },
  {
    method: "delete",
    path: "/layers/:id/items/:fid",
    operationId: "deleteLayerItem",
    tag: "Items",
    summary: "Delete a feature",
    description: `Deletes the feature if it is unchanged since the etag in \`If-Match\` (D-125). ${AFTER_EDIT}`,
    auth: "user",
    internal: true,
    params: ITEM_PARAMS,
    responses: {
      200: {
        description: "The layer's new revision.",
        schema: z.strictObject({ revision: z.number().int() }),
      },
    },
    errors: [...writeErrors, ...matchErrors],
  },
  {
    method: "get",
    path: "/layers/:id/edits",
    operationId: "listLayerEdits",
    tag: "Items",
    summary: "List a layer's edits",
    description:
      "The edit log (D-128): every saved feature edit, newest first, with the feature before and after as GeoJSON in WGS84.",
    auth: "admin",
    internal: true,
    params: { id: "The layer's id." },
    query: EditsQuery,
    responses: {
      200: {
        description: "A page of edits.",
        schema: z.strictObject({
          edits: z.array(EditSchema),
          next: z.string().nullable().meta({ description: "The cursor of the next page." }),
        }),
      },
    },
    errors: [
      { status: 400, code: "invalid_query", when: "An unknown parameter or a limit out of range." },
      { status: 400, code: "invalid_cursor", when: "The cursor is not valid." },
      { status: 404, code: "layer_not_found", when: "No such layer." },
    ],
  },
];
