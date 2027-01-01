import { isDeepStrictEqual } from "node:util";
import { attributeKind } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { type AuthEnv, adminOnly, type CurrentUser, type LayerRight } from "../auth/guard.js";
import { APP_NAME } from "../brand.js";
import { Keywords } from "../catalogue/keywords.js";
import type { EditBlock } from "../data/editable.js";
import { featureIdOf } from "../data/query.js";
import {
  MAX_SEARCH_ATTRIBUTES,
  searchAttributesProblem,
  searchableAttributes,
  searchCandidates,
} from "../data/search.js";
import type { DataService } from "../data/service.js";
import { ApiError, apiErrorResponse, errorJson, notThere, notThereMessage } from "../errors.js";
import { isExportable } from "../exports/access.js";
import { type JobJson, type JobRow, jobToJson } from "../jobs/service.js";
import { madeByRecipe } from "../openapi/recipe-error.js";
import { LayerRefSchema, named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";
import type { LayerUserAccess, PermissionService } from "../permissions/service.js";
import {
  fieldsBodyProblem,
  fieldsProblem,
  fieldsTooLarge,
  LayerFieldJson,
  LayerFieldSchema,
  MAX_FIELDS_BYTES,
  popupTitleProblem,
  readersFields,
} from "../registry/fields.js";
import { KEY_CHECKS } from "../registry/key-check.js";
import type { Editing, Layer, LayerRegistry, RasterBuildJson } from "../registry/layers.js";
import { uploadChanged } from "../registry/layers.js";
import { RasterSettings } from "../registry/raster.js";
import { hasSizedTable, type TableSize } from "../registry/table-size.js";
import { REMOTE_PROTOCOLS, RemoteOptions } from "../remote/options.js";
import { type RemoteService, remoteJson } from "../remote/service.js";
import type { StyleService } from "../styles/service.js";
import type { UploadService } from "../uploads/service.js";
import { type NamePeople, nameOwn } from "../users/names.js";
import { JobSchema, tooManyLoads } from "./jobs.js";
import {
  anyOf,
  contains,
  Limit,
  Offset,
  pageOf,
  parseListQuery,
  Search,
  sortParam,
  Total,
} from "./list-query.js";
import { StyleSchema } from "./style-schema.js";

/** The most ids `GET /api/layers` takes: the most layers a map has. */
const MAX_LAYER_IDS = 100;

/** What `GET /api/layers` sorts by (D-143). */
const LAYER_SORTS = ["title", "updated", "created", "kind", "mode"] as const;

const LayerListQuery = z.strictObject({
  kind: anyOf(["vector", "raster"], "layers of this kind").optional(),
  mode: anyOf(["live", "cached", "published"], "layers in this mode").optional(),
  visibility: anyOf(["private", "public"], "layers with this visibility").optional(),
  source: anyOf(["postgis_table", "upload", "remote"], "layers from this source").optional(),
  id: z
    .string()
    .transform((text) =>
      text
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .filter(Boolean),
    )
    .pipe(z.array(z.uuid()).min(1).max(MAX_LAYER_IDS))
    .optional()
    .meta({
      description: `Only the layers with these ids: one, or up to ${MAX_LAYER_IDS} separated by commas. One the caller doesn't read, or that doesn't exist, is left out.`,
    }),
  include: anyOf(["styles"], "what to add to each layer").optional().meta({
    description:
      "What to add to each layer: `styles`, its styles as `GET /api/layers/{id}/styles` gives them (D-226).",
  }),
  q: Search("the title, slug or keywords").optional(),
  sort: sortParam(LAYER_SORTS, "title").optional(),
  limit: Limit.optional().meta({
    description: "Rows per page, 1 to 200. Without it, every layer that matches.",
  }),
  offset: Offset.optional(),
});
type LayerListFilter = z.output<typeof LayerListQuery>;

/** Filters, sorts and pages the layers the caller reads, in memory (D-143). */
function listLayers(layers: LayerView[], filter: LayerListFilter) {
  const q = filter.q;
  const matches = layers.filter(
    (layer) =>
      (!filter.kind || filter.kind.includes(layer.kind)) &&
      (!filter.mode || filter.mode.includes(layer.mode)) &&
      (!filter.visibility || filter.visibility.includes(layer.visibility)) &&
      (!filter.source || filter.source.includes(layer.sourceType)) &&
      (!q ||
        contains(layer.title, q) ||
        contains(layer.slug, q) ||
        layer.keywords.some((keyword) => contains(keyword, q))),
  );
  const sort = filter.sort ?? { field: "title", descending: false };
  const time = (value: Date | string) => new Date(value).getTime();
  const key = (layer: LayerView): string | number =>
    sort.field === "title"
      ? layer.title.toLocaleLowerCase()
      : sort.field === "updated"
        ? time(layer.updatedAt)
        : sort.field === "created"
          ? time(layer.createdAt)
          : layer[sort.field];
  const sign = sort.descending ? -1 : 1;
  const sorted = matches.toSorted((a, b) => {
    const ka = key(a);
    const kb = key(b);
    const byKey = ka < kb ? -1 : ka > kb ? 1 : 0;
    return sign * (byKey || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  });
  return { layers: pageOf(sorted, filter.offset ?? 0, filter.limit), total: matches.length };
}

const RegisterBody = z.strictObject({
  schema: z.string().min(1),
  table: z.string().min(1),
  geometryColumn: z.string().min(1).optional(),
  primaryKey: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
});

const nullableText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim() || null)
    .nullable()
    .optional();

const ListingBody = z.strictObject({ listed: z.boolean() });

const UpdateBody = z.strictObject({
  title: z.string().max(200).optional(),
  description: nullableText(5000),
  attribution: nullableText(1000),
  licence: nullableText(200),
  // Catalogue metadata (D-122): no revision bump.
  keywords: Keywords.optional(),
  contact: nullableText(300),
  visibility: z.enum(["public", "private"]).optional(),
  minZoom: z.number().int().optional(),
  maxZoom: z.number().int().optional(),
  mode: z.enum(["live", "cached", "published"]).optional(),
  // Range and whole seconds are the registry's check (invalid_cache_max_age).
  cacheMaxAgeSeconds: z.number().optional(),
  // D-086: a switch to cached or public removes row rules only when allowed.
  dropRowRules: z.boolean().optional(),
  wholeLayerRead: z.array(z.uuid()).max(1000).optional(),
  // D-089, D-088: checked against the data service's candidates below.
  featureIdColumn: z.string().min(1).max(63).nullable().optional(),
  timeAttribute: z.string().min(1).max(63).nullable().optional(),
  // D-134: text attributes only, checked below.
  searchAttributes: z.array(z.string().min(1).max(63)).max(MAX_SEARCH_ATTRIBUTES).optional(),
  // D-158: shape errors answer invalid_fields and invalid_popup_title too.
  fields: z.array(LayerFieldSchema).optional(),
  previousFields: z
    .array(z.looseObject({ name: z.string() }))
    .optional()
    .meta({
      description:
        "The layer's `fields` when they were read. With it, the change is refused if they are others now (D-180); without it, the last save wins.",
    }),
  popupTitle: z.string().min(1).nullable().optional(),
  attachments: z
    .strictObject({ enabled: z.boolean().optional(), private: z.boolean().optional() })
    .optional(),
});

const DeleteQuery = z.strictObject({
  deleteUpload: z.uuid().optional().meta({
    description:
      "Also delete this upload, the file the layer's data came from (D-156): the layer's current `uploadId`. The answer then says whether the file was deleted. Without it the file is kept, for as long as files that no layer uses are kept (D-258).",
  }),
});

// Range and whole numbers are the registry's check (invalid_max_zoom).
const PublishBody = z.strictObject({
  maxZoom: z.number().optional(),
  dropRowRules: z.boolean().optional(),
  wholeLayerRead: z.array(z.uuid()).max(1000).optional(),
});

/** Refresh (D-051, D-132): the body may be empty. */
const RefreshBody = z.strictObject({ allowDroppedColumns: z.boolean().optional() });

/** What a refresh changed in the layer's columns (D-132); null for rasters. */
const RefreshedColumnsSchema = z
  .strictObject({
    added: z.array(z.string()),
    removed: z.array(z.string()),
    retyped: z.array(z.string()),
    geometryTypeChanged: z.boolean(),
    sridChanged: z.boolean(),
    removedPermissions: z.array(
      z.strictObject({
        id: z.uuid(),
        teamId: z.uuid(),
        teamName: z.string(),
        action: z.string(),
      }),
    ),
    reset: z.array(z.string()),
    styleWarnings: z.array(
      z.strictObject({ styleId: z.uuid(), styleName: z.string(), columns: z.array(z.string()) }),
    ),
  })
  .nullable();

/** Reprocess of a raster layer (D-103): the settings, checked against its inspection. */
const ReprocessBody = z.strictObject({ settings: RasterSettings });

const PermissionBody = z.strictObject({
  // Checked against the layer's attributes by validateRowRule (invalid_row_rule).
  rowFilter: z
    .unknown()
    .refine((v) => v !== undefined, "rowFilter is required; null for the whole layer."),
  // The export permission beside read (D-099); absent leaves it as it is, and false for a new read.
  export: z.boolean().optional(),
  // The write permission beside read (D-125); absent leaves it as it is, and false for a new read.
  write: z.boolean().optional(),
  // The manage permission (D-169); needs the whole layer. Absent as for write.
  manage: z.boolean().optional(),
  publicMaps: z.enum(["keep", "makePrivate"]).optional().meta({
    description:
      "With a row rule: what to do with the public maps that show the layer whole to everyone (D-225), as `GET /layers/{id}/maps` names them with `opensLayer`. `makePrivate` makes them private together with the rule or not at all, and the answer lists them in `madePrivate`. `keep`, or nothing, leaves them public: everyone still sees every row there, and the answer lists them in `publicMaps`. With `rowFilter: null` it changes nothing.",
  }),
});

/** Stands in when no permission service is given: nothing readable, nothing to change. */
const noPermissions: PermissionService = {
  forLayer: () =>
    Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  put: () => Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  remove: () =>
    Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  team: async () => undefined,
  readAccess: async () => new Map(),
  access: async () => new Map(),
  teamPermissions: async () => ({ permissionsByTeam: new Map() }),
  managedOf: async () => new Set(),
  managers: async () => new Map(),
  openUploads: async () => new Set(),
  downloadableOriginals: async () => new Set(),
  publicMapsOpening: async () => [],
};

/** The layer, or undefined when there is none; other errors are thrown. */
async function findLayer(registry: Pick<LayerRegistry, "get">, id: string) {
  try {
    return await registry.get(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return undefined;
    throw e;
  }
}

/** Unknown and unreadable look the same (D-085, D-111). */
const unknownLayer = (id: string) => errorJson("layer_not_found", notThereMessage("layer"), { id });

/** What the feature settings need from the data service (D-089, D-088). */
export type FeatureSettingsData = Pick<DataService, "featureIdCandidates" | "timeCandidates">;

/**
 * The layer JSON: the row, with the feature id the data service uses (D-089),
 * the thumbnail's URL in place of its id and type (D-123), and the attachment
 * settings as one object (D-186).
 */
export function layerJson<T extends Layer>(
  layer: T,
): Omit<
  T,
  "thumbnailId" | "thumbnailType" | "attachmentsEnabled" | "attachmentsPrivate" | "editing"
> & {
  effectiveFeatureId: string | null;
  thumbnailUrl: string | null;
  attachments: { enabled: boolean; private: boolean };
} {
  const {
    thumbnailId,
    thumbnailType: _,
    attachmentsEnabled,
    attachmentsPrivate,
    // The admin's decision is `GET /layers/:id/editing`; what follows from it, the presenter's.
    editing: __,
    ...rest
  } = layer;
  return {
    ...rest,
    attachments: { enabled: attachmentsEnabled, private: attachmentsPrivate },
    effectiveFeatureId: featureIdOf(layer) ?? null,
    thumbnailUrl: thumbnailId ? `/pub/thumbnails/${thumbnailId}` : null,
  };
}

/** A layer as every /api response holding one has it (D-111): `GET /api/layers/:id`. */
export type LayerView = ReturnType<typeof layerJson<Layer>> & {
  remote?: ReturnType<typeof remoteJson>;
  build?: RasterBuildJson | null;
  /** `whole` or `rows`, by the caller's teams; null for admins, who read all (D-085). */
  access: LayerUserAccess["read"] | null;
  /** Whether the caller may export the layer (D-099). */
  canExport: boolean;
  /** Whether the caller may edit the layer's features now (D-125): write, and no `editBlock`. */
  canEdit: boolean;
  /** Why the layer cannot be edited now, for anyone; null when it can (D-125). */
  editBlock: EditBlock | null;
  /** What can be done with its features now; null with an `editBlock` (D-192). */
  editing: Editing | null;
  /** Whether the caller manages the layer (D-169). */
  canManage: boolean;
  /** Whether the caller may make it public, or private again (D-170). */
  canMakePublic: boolean;
  /** The teams with `manage`: all of them for admins, their own for others. */
  managedBy: { id: string; name: string }[];
  canDownloadOriginal: boolean;
  /** The table's size by the planner's figures; null where there is none or it is unknown. */
  dataSize: TableSize | null;
  /** A team has a row rule on it: said only to who manages it. */
  hasRowRules: boolean;
  /** It is made from other layers (D-253). */
  hasRecipe: boolean;
};

/** Turns layers into what the caller sees of them (D-111). */
export interface LayerPresenter {
  /** The layers the caller reads, in order; the others are left out. */
  many(layers: Layer[], user: CurrentUser): Promise<LayerView[]>;
  /** One layer, or undefined when the caller cannot read it. */
  one(layer: Layer, user: CurrentUser): Promise<LayerView | undefined>;
}

const NO_SOURCE = {
  sourceSchema: null,
  sourceTable: null,
  geometryColumn: null,
} as const;

/**
 * The one layer object of /api (D-111): the row with `effectiveFeatureId`,
 * `remote` for remote layers (D-091: the source for admins, only the protocol
 * and the proxy flag for others, never the secret, D-093), `build` for an
 * uploaded raster (its current build's tile and value encoding and file sizes,
 * D-102, D-103), and what the caller may do with it: `access`, `canExport`,
 * `canEdit` with the layer's `editBlock` (D-125), `canManage` and
 * `canMakePublic` (D-169, D-170). `uploadId` is null for a caller who may not
 * open that upload, and the source table and its columns for one who doesn't
 * manage the layer (D-220).
 */
export function layerPresenter(
  registry: Pick<LayerRegistry, "rasterBuilds" | "editStates" | "tableSizes" | "rowRuled" | "made">,
  permissions: Pick<
    PermissionService,
    "access" | "managers" | "openUploads" | "downloadableOriginals"
  > = noPermissions,
  remote?: Pick<RemoteService, "forLayers"> | undefined,
): LayerPresenter {
  async function many(layers: Layer[], user: CurrentUser): Promise<LayerView[]> {
    const access = user.isAdmin ? undefined : await permissions.access(user, layers);
    const readable = access ? layers.filter((l) => access.has(l.id)) : layers;
    const ids = readable.filter((l) => l.sourceType === "remote").map((l) => l.id);
    const rows = remote && ids.length > 0 ? await remote.forLayers(ids) : new Map();
    const rasters = readable.some((l) => l.kind === "raster" && l.sourceType === "upload")
      ? await registry.rasterBuilds(readable)
      : new Map<string, RasterBuildJson>();
    const states = await registry.editStates(readable);
    // Only an upload layer without a file can be one.
    const candidates = readable.filter((l) => l.sourceType === "upload" && l.uploadId === null);
    const made =
      candidates.length > 0 ? await registry.made(candidates.map((l) => l.id)) : new Set<string>();
    const managers = user.isAdmin
      ? await permissions.managers(readable.map((l) => l.id))
      : undefined;
    const uploads = user.isAdmin
      ? undefined
      : await permissions.openUploads(
          user,
          readable.flatMap((l) => (l.uploadId ? [l.uploadId] : [])),
        );
    const originals = await permissions.downloadableOriginals(
      user,
      readable.filter((l) => l.uploadId).map((l) => l.id),
    );
    // One look at the catalogs for all of them, and none without such a layer.
    const sized = readable.filter(hasSizedTable);
    const sizes =
      sized.length > 0 ? await registry.tableSizes(sized) : new Map<string, TableSize>();
    // Row rules exist in live mode only (D-043), and are for who manages the layer to know of.
    const ruleCandidates = sized
      .filter((l) => l.mode === "live" && (access?.get(l.id)?.manage ?? user.isAdmin))
      .map((l) => l.id);
    const ruled =
      ruleCandidates.length > 0 ? await registry.rowRuled(ruleCandidates) : new Set<string>();
    return readable.map((l) => {
      const hasRecipe = made.has(l.id);
      // Whatever its table allows (D-253).
      const block = hasRecipe ? "has_recipe" : (states.get(l.id)?.block ?? null);
      const row = rows.get(l.id);
      const mine = access?.get(l.id);
      return {
        ...layerJson(l),
        // The rules are for whoever edits or sets them (D-180).
        ...(mine && !mine.write && !mine.manage ? { fields: readersFields(l.fields) } : {}),
        // Where the data lies in the database is for who works on it (D-220).
        ...(mine && !mine.manage ? NO_SOURCE : {}),
        // The extent covers every row: not for a caller under a row rule (D-113).
        ...(mine?.read === "rows" ? { extent: null } : {}),
        ...(uploads && !(l.uploadId && uploads.has(l.uploadId)) ? { uploadId: null } : {}),
        ...(row ? { remote: remoteJson(row, user.isAdmin && !user.key) } : {}),
        ...(l.kind === "raster" && l.sourceType === "upload"
          ? { build: rasters.get(l.id) ?? null }
          : {}),
        access: mine ? mine.read : null,
        canExport: mine ? mine.export : isExportable(l),
        canEdit: (mine ? mine.write : user.isAdmin) && block === null && states.has(l.id),
        editBlock: block,
        editing: hasRecipe ? null : (states.get(l.id)?.editing ?? null),
        canManage: mine ? mine.manage : user.isAdmin,
        canMakePublic: mine ? mine.makePublic : user.isAdmin,
        managedBy: mine ? mine.managedBy : (managers?.get(l.id) ?? []),
        canDownloadOriginal: originals.has(l.id),
        // Like the extent, it covers every row: not for a caller under a row rule (D-113).
        dataSize: mine?.read === "rows" ? null : (sizes.get(l.id) ?? null),
        hasRowRules: ruled.has(l.id),
        hasRecipe,
      };
    });
  }
  return {
    many,
    one: async (layer, user) => (await many([layer], user))[0],
  };
}

/** The layer as the caller sees it, for a caller who has just changed it. */
export async function presentChanged(
  present: LayerPresenter,
  layer: Layer,
  user: CurrentUser,
): Promise<LayerView> {
  const view = await present.one(layer, user);
  if (!view) throw notThere("layer", layer.id);
  return view;
}

const ID_KINDS = new Set(["number", "text", "uuid"]);
const INTEGER_TYPES = new Set(["smallint", "integer", "bigint"]);

/** Why a column cannot be the feature id; the candidates passed the database checks. */
function featureIdProblem(layer: Layer, column: string, candidates: readonly string[]): string {
  const attr = layer.attributes.find((a) => a.name === column);
  const options =
    candidates.length > 0 ? ` Columns that can: ${candidates.join(", ")}.` : " No column can.";
  if (!attr || column === layer.geometryColumn) {
    return `“${column}” is not a registered attribute of the layer.${options}`;
  }
  const type = attr.type.trim().toLowerCase();
  const kind = attributeKind(type);
  if (!ID_KINDS.has(kind) || (kind === "number" && !INTEGER_TYPES.has(type))) {
    return `“${column}” is ${attr.type}: a feature id must be an integer, text or uuid.${options}`;
  }
  return `“${column}” must be NOT NULL and have a unique index of its own.${options}`;
}

/**
 * GET and HEAD of one layer and what hangs off it (its styles) answer 404 to
 * a non-admin who cannot read the layer, as if it did not exist (D-085).
 */
export function layerReadGuard(
  registry: Pick<LayerRegistry, "get">,
  permissions: Pick<PermissionService, "readAccess"> = noPermissions,
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const user = c.var.user;
    if (user.isAdmin || (c.req.method !== "GET" && c.req.method !== "HEAD")) return next();
    const id = c.req.param("id") ?? "";
    const layer = await findLayer(registry, id);
    const access = layer ? await permissions.readAccess(user, [layer]) : undefined;
    if (!layer || !access?.has(layer.id)) return c.json(unknownLayer(id), 404);
    await next();
  });
}

/**
 * What a non-admin may do with one layer, for the guard (D-171): from the
 * database, so a change applies at once.
 */
export function layerRightOf(
  registry: Pick<LayerRegistry, "get">,
  permissions: Pick<PermissionService, "access"> = noPermissions,
) {
  return async (user: CurrentUser, id: string): Promise<LayerRight> => {
    const layer = await findLayer(registry, id);
    const access = layer && (await permissions.access(user, [layer])).get(layer.id);
    if (!access) return "none";
    return access.manage ? "manages" : "reads";
  };
}

/**
 * Routes for the schema registry and layer permissions, under /api. What each
 * needs is in auth/requirements.ts (D-171), applied by the /api guards; who
 * manages a layer is checked again by the services that change it. A non-admin reads only the layers their
 * teams can read (D-085), each with `access`: "whole" or "rows" (null for
 * admins, who read all), and `canExport`: whether the caller may export it
 * (D-099).
 */
export function layerRoutes(
  registry: LayerRegistry,
  permissionService?: PermissionService | undefined,
  features?: FeatureSettingsData | undefined,
  remote?: Pick<RemoteService, "forLayers"> | undefined,
  uploads?: Pick<UploadService, "checkUnused" | "tryDelete"> | undefined,
  people: NamePeople = nameOwn,
  styles?: Pick<StyleService, "listFor"> | undefined,
): Hono<AuthEnv> {
  // Without the service a non-admin reads no layer (fail closed).
  const permissions = permissionService ?? noPermissions;
  const present = layerPresenter(registry, permissions, remote);
  const presentJob = async (job: JobRow, user: CurrentUser): Promise<JobJson> => {
    const json = jobToJson(job);
    await people(user, [json.createdBy]);
    return json;
  };
  const routes = new Hono<AuthEnv>();

  routes.onError(apiErrorResponse);

  // Who reads a layer is for admins alone (D-169), whatever the guard's table says.
  routes.use("/layers/:id/permissions", adminOnly);
  routes.use("/layers/:id/permissions/*", adminOnly);

  // PostGIS tables the app's database role can read, with what registration needs to know.
  routes.get("/sources/postgis", async (c) => c.json({ tables: await registry.listSources() }));

  routes.get("/layers", async (c) => {
    const parsed = parseListQuery(c, LayerListQuery);
    if ("response" in parsed) return parsed.response;
    const { id, include } = parsed.data;
    const wanted = id && new Set(id);
    const all = await registry.list();
    const readable = await present.many(
      wanted ? all.filter((layer) => wanted.has(layer.id)) : all,
      c.var.user,
    );
    const page = listLayers(readable, parsed.data);
    if (!include?.includes("styles")) return c.json(page);
    // Only of the layers the caller reads: the page holds no other (D-085).
    const found = await styles?.listFor(page.layers);
    return c.json({
      ...page,
      layers: page.layers.map((layer) => ({ ...layer, styles: found?.get(layer.id) ?? [] })),
    });
  });

  routes.post("/layers", async (c) => {
    const body = RegisterBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const { layer, keyCheck } = await registry.registerTableChecked(body.data);
    return c.json({ layer: await presentChanged(present, layer, c.var.user), keyCheck }, 201);
  });

  routes.get("/layers/:id", async (c) => {
    const id = c.req.param("id");
    // Unknown and unreadable look the same (D-085).
    const layer = await findLayer(registry, id);
    const view = layer ? await present.one(layer, c.var.user) : undefined;
    if (!view) return c.json(unknownLayer(id), 404);
    return c.json({ layer: view });
  });

  // In the catalogue or not (D-208): admins only, by the table of requirements.
  routes.put("/layers/:id/listing", async (c) => {
    const body = ListingBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const layer = await registry.setListed(c.req.param("id"), body.data.listed);
    return c.json({ layer: await presentChanged(present, layer, c.var.user) });
  });

  routes.patch("/layers/:id", async (c) => {
    const raw = await c.req.json().catch(() => undefined);
    const body = UpdateBody.safeParse(raw);
    if (!body.success) {
      const problem = fieldsBodyProblem(body.error, raw);
      if (problem) return c.json(problem, 400);
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const id = c.req.param("id");
    const changes = { ...body.data };
    const { featureIdColumn, timeAttribute, searchAttributes, fields, popupTitle } = changes;
    let before: Layer | undefined;
    if (
      featureIdColumn !== undefined ||
      timeAttribute !== undefined ||
      searchAttributes !== undefined ||
      fields !== undefined ||
      popupTitle !== undefined
    ) {
      const layer = await registry.get(id);
      before = layer;
      if (featureIdColumn !== undefined && featureIdColumn !== null) {
        if (featureIdColumn === layer.primaryKey) {
          // The default: stored as null, so it follows the primary key (D-089).
          changes.featureIdColumn = null;
        } else {
          const candidates = features ? await features.featureIdCandidates(layer) : [];
          if (!candidates.includes(featureIdColumn)) {
            return c.json(
              {
                error: "invalid_feature_id_column",
                message: featureIdProblem(layer, featureIdColumn, candidates),
              },
              400,
            );
          }
        }
      }
      if (timeAttribute !== undefined && timeAttribute !== null) {
        const candidates = features ? await features.timeCandidates(layer) : [];
        if (!candidates.includes(timeAttribute)) {
          return c.json(
            {
              error: "invalid_time_attribute",
              message:
                `“${timeAttribute}” cannot be the time attribute: it must be a registered date or timestamp attribute.` +
                (candidates.length > 0 ? ` Attributes that can: ${candidates.join(", ")}.` : ""),
            },
            400,
          );
        }
      }
      if (searchAttributes !== undefined) {
        const problem = searchAttributesProblem(layer, searchAttributes);
        if (problem) return c.json({ error: "invalid_search_attributes", message: problem }, 400);
      }
      if (fields !== undefined) {
        const problem = fieldsProblem(layer, fields);
        if (problem) return c.json({ error: "invalid_fields", ...problem }, 400);
        if (fieldsTooLarge(fields)) {
          return c.json(
            {
              error: "fields_too_large",
              message: `The field settings can take at most ${MAX_FIELDS_BYTES / 1024} KB. Shorten the lists of choices or the descriptions.`,
            },
            413,
          );
        }
      }
      if (popupTitle !== undefined) {
        const problem = popupTitleProblem(layer, popupTitle);
        if (problem) return c.json({ error: "invalid_popup_title", message: problem }, 400);
      }
    }
    const layer = await registry.update(id, changes, c.var.user);
    // The audit trail says which field settings changed (D-145, D-158), not just were sent.
    const old = before;
    const fieldSettings = old
      ? (["fields", "popupTitle"] as const).filter((k) => !isDeepStrictEqual(old[k], layer[k]))
      : [];
    const { attachments } = changes;
    if (fieldSettings.length > 0 || attachments) {
      c.set("audit", {
        details: {
          ...(fieldSettings.length > 0 ? { fieldSettings } : {}),
          ...(attachments ? { attachments } : {}),
        },
      });
    }
    return c.json({ layer: await presentChanged(present, layer, c.var.user) });
  });

  // The feature id and time attribute settings (D-088, D-089), for whoever manages the layer.
  routes.get("/layers/:id/feature-settings", async (c) => {
    const layer = await registry.get(c.req.param("id"));
    const [idCandidates, timeCandidates] = features
      ? await Promise.all([features.featureIdCandidates(layer), features.timeCandidates(layer)])
      : [[], []];
    return c.json({
      featureIdColumn: layer.featureIdColumn,
      timeAttribute: layer.timeAttribute,
      searchAttributes: searchableAttributes(layer),
      effectiveFeatureId: featureIdOf(layer) ?? null,
      idCandidates,
      timeCandidates,
      searchCandidates: searchCandidates(layer),
    });
  });

  routes.delete("/layers/:id", async (c) => {
    // Strict, unlike a list's query: a misspelt parameter must not delete the layer.
    const query = DeleteQuery.safeParse(c.req.query());
    if (!query.success) {
      return c.json(errorJson("invalid_query", z.prettifyError(query.error)), 400);
    }
    // The file the caller saw, by id: a replace may have given the layer another since.
    const named = query.data.deleteUpload?.toLowerCase();
    if (!named) {
      await registry.remove(c.req.param("id"), c.var.user);
      return c.json({ uploadDeleted: null });
    }
    if (!uploads) throw new ApiError(503, "unavailable", "Uploads are not served here.");
    // Refused before anything is deleted (D-156); remove checks the upload again, under a lock.
    const { id, uploadId } = await registry.get(c.req.param("id"));
    if (uploadId !== named) throw uploadChanged();
    const upload = await uploads.checkUnused(named, id, c.var.user);
    await registry.remove(id, c.var.user, { uploadId: named });
    // The layer is gone by now: a file that cannot be deleted is logged and kept.
    const uploadDeleted = await uploads.tryDelete(named, c.var.user);
    c.set("audit", {
      details: { upload: { id: named, filename: upload.filename, deleted: uploadDeleted } },
    });
    return c.json({ uploadDeleted });
  });

  // The refresh action (D-051): bumps the revision so clients and caches refetch,
  // and captures a table's columns again (D-132).
  routes.post("/layers/:id/refresh", async (c) => {
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = undefined;
      }
    }
    const body = RefreshBody.safeParse(raw);
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const { layer, columns, keyCheck } = await registry.refresh(
      c.req.param("id"),
      c.var.user,
      body.data,
    );
    return c.json({ layer: await presentChanged(present, layer, c.var.user), columns, keyCheck });
  });

  // The tile cache (D-075, D-076).
  routes.get("/layers/:id/cache", async (c) => {
    const cache = await registry.cacheStats(c.req.param("id"));
    await people(c.var.user, [cache.lastPurge?.createdBy]);
    return c.json({ cache });
  });

  // Emptying the cache only frees space: tiles are drawn again on request.
  routes.delete("/layers/:id/cache", async (c) => {
    const job = await registry.emptyCache(c.req.param("id"), c.var.user);
    return c.json({ job: await presentJob(job, c.var.user) }, 202);
  });

  // Published mode (D-078): a build job publishes the layer when it succeeds.
  routes.post("/layers/:id/publish", async (c) => {
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = undefined;
      }
    }
    const body = PublishBody.safeParse(raw);
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const job = await registry.publish(c.req.param("id"), body.data, c.var.user);
    return c.json({ job: await presentJob(job, c.var.user) }, 202);
  });

  // Permissions (D-083), admins only, reads included.
  routes.get("/layers/:id/permissions", async (c) => {
    return c.json(await permissions.forLayer(c.req.param("id")));
  });

  routes.put("/layers/:id/permissions/:teamId", async (c) => {
    const body = PermissionBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const { permission, madePrivate, madeLayers } = await permissions.put(
      c.req.param("id"),
      c.req.param("teamId"),
      body.data.rowFilter,
      body.data.export,
      body.data.write,
      body.data.manage,
      body.data.publicMaps === "makePrivate"
        ? { id: c.var.user.id, email: c.var.user.email }
        : undefined,
    );
    // Read after the rule is stored: a map made public since had to be an admin's to open it.
    const publicMaps =
      permission.rowFilter === null ? [] : await permissions.publicMapsOpening(c.req.param("id"));
    return c.json({ permission, publicMaps, madePrivate, madeLayers });
  });

  routes.delete("/layers/:id/permissions/:teamId", async (c) => {
    await permissions.remove(c.req.param("id"), c.req.param("teamId"));
    return c.body(null, 204);
  });

  // Reprocess an uploaded raster with new settings (D-103).
  routes.post("/layers/:id/reprocess", async (c) => {
    const body = ReprocessBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const job = await registry.reprocess(c.req.param("id"), body.data.settings, c.var.user);
    return c.json({ job: await presentJob(job, c.var.user) }, 202);
  });

  // The files the layer's data came from (D-116). An upload the caller may not
  // open keeps its name, without its id.
  routes.get("/layers/:id/files", async (c) => {
    const files = await registry.files(c.req.param("id"));
    const open = await permissions.openUploads(
      c.var.user,
      files.flatMap((f) => (f.uploadId ? [f.uploadId] : [])),
    );
    return c.json({
      files: c.var.user.isAdmin
        ? files
        : files.map((f) => (f.uploadId && open.has(f.uploadId) ? f : { ...f, uploadId: null })),
    });
  });

  // The layer's builds and the build job to show.
  routes.get("/layers/:id/builds", async (c) => {
    const builds = await registry.builds(c.req.param("id"));
    await people(c.var.user, [builds.activeJob?.createdBy]);
    return c.json(builds);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A row rule (D-084), as packages/schemas/rules/row_rule.schema.json describes it. */
export const RowRuleJson = z.record(z.string(), z.unknown()).meta({
  description:
    'A row rule (D-084): tests on the layer\'s attributes or geometry, combined with `all`, `any` and `not`, such as `{"all": [{"attr": "kind", "op": "in", "values": ["park"]}, {"attr": "area", "op": "ge", "value": 10}]}`. `op`: `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `contains` (with `value`), `in`, `not_in` (with `values`), `is_null`, `not_null`, `intersects` (with a `geometry` and no `attr`). Its JSON Schema is `row_rule.schema.json` in packages/schemas/rules.',
});

const RemoteRuleJson = z.strictObject({
  name: z.string(),
  value: z
    .string()
    .optional()
    .meta({ description: "Absent in a query rule: the parameter is removed." }),
});

/** A remote layer's source as admins see it (`RemoteJsonAdmin`): never the secret (D-093). */
export const RemoteSourceSchema = named(
  "RemoteSource",
  "Where a remote layer's tiles come from (D-091), as admins see it with a session. The secret is never returned: only whether one is set.",
  z.strictObject({
    protocol: z.enum(REMOTE_PROTOCOLS as [string, ...string[]]),
    url: z.string().meta({ description: "The address as given." }),
    urlTemplate: z.string().meta({ description: "The tile URL template derived from it." }),
    options: RemoteOptions,
    proxy: z.boolean().meta({ description: `Tiles go through ${APP_NAME}'s proxy (D-092).` }),
    headerRules: z.array(RemoteRuleJson),
    queryRules: z.array(RemoteRuleJson),
    hasSecret: z.boolean(),
    secretUpdatedAt: Timestamp.nullable(),
  }),
);

/** What a non-admin sees of a remote layer's source (`RemoteJsonPublic`). */
const RemoteSourceSummarySchema = named(
  "RemoteSourceSummary",
  "What a user who is not an admin, or any API key (D-172), sees of a remote layer's source.",
  z.strictObject({
    protocol: z.enum(REMOTE_PROTOCOLS as [string, ...string[]]),
    proxy: z.boolean(),
  }),
);

const DemEncodingJson = z
  .strictObject({ scale: z.number(), offset: z.number() })
  .meta({ description: "A data raster's value encoding: value = code × scale + offset (D-103)." });

const SourceName = z.string().nullable().meta({
  description:
    "Where the data lies in the database. Null for a layer without a table, and for a caller who doesn't manage the layer (`canManage`).",
});

/** The columns of `karta.layers`, as the JSON has them. */
const layerRowShape = {
  id: Uuid,
  slug: z.string().meta({ description: "Unique; names the layer in /ogc and /pub URLs." }),
  kind: z.enum(["vector", "raster"]),
  sourceType: z.enum(["postgis_table", "upload", "remote"]),
  sourceSchema: SourceName,
  sourceTable: SourceName,
  geometryColumn: SourceName,
  geometryType: z.string().nullable().meta({ description: "Point, MultiPolygon, … or Geometry." }),
  srid: z.number().int().nullable(),
  primaryKey: SourceName,
  featureIdColumn: z
    .string()
    .nullable()
    .meta({ description: "The feature id column (D-089); null: the primary key." }),
  timeAttribute: z
    .string()
    .nullable()
    .meta({ description: "The date or timestamp attribute `datetime` filters on (D-088)." }),
  searchAttributes: z.array(z.string()).meta({
    description: "The text attributes the shared map viewer searches (D-134); empty: not searched.",
  }),
  fields: z.array(LayerFieldJson).meta({
    description:
      "How attributes are shown, in order (D-158). An entry whose attribute is gone stays until the next save, and is to be ignored.",
  }),
  popupTitle: z.string().nullable().meta({
    description:
      "The attribute whose value heads a feature's popup (D-158); null: the layer's title. Ignored while the attribute is gone.",
  }),
  raster: z.record(z.string(), z.unknown()).nullable().meta({
    description: "Raster layers: the worker's inspection and the build's settings (D-103).",
  }),
  uploadId: Uuid.nullable().meta({
    description:
      "The upload the data came from. Null too for a caller who may not open it: someone who isn't a publisher in its team, nor an admin (D-169).",
  }),
  attributes: z
    .array(z.strictObject({ name: z.string(), type: z.string() }))
    .meta({ description: "The columns put in tiles as properties, with their PostgreSQL types." }),
  mode: z.enum(["live", "cached", "published"]),
  revision: z.number().int().meta({
    description: "Bumped by a re-ingest, a change to tile contents, or a refresh (D-051).",
  }),
  cacheMaxAgeSeconds: z.number().int().nullable(),
  visibility: z.enum(["public", "private"]),
  listed: z.boolean().meta({
    description:
      "A public layer is in the catalogue and open to search engines (D-208). Without it, the layer is public for those who know its address.",
  }),
  title: z.string(),
  description: z.string().nullable(),
  attribution: z.string().nullable(),
  licence: z.string().nullable(),
  keywords: z.array(z.string()).meta({ description: "For search and the catalogue (D-122)." }),
  contact: z.string().nullable().meta({ description: "Who to ask about the data (D-122)." }),
  extent: z.array(z.number()).nullable().meta({
    description:
      "[west, south, east, north] in WGS84. Null for a caller under a row rule: it covers every row (D-113).",
  }),
  minZoom: z.number().int(),
  maxZoom: z.number().int(),
  currentBuildId: Uuid.nullable().meta({ description: "The build a published layer serves." }),
  defaultStyleId: Uuid.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
};

export { LayerRefSchema };

const layerShape = {
  ...layerRowShape,
  effectiveFeatureId: z.string().nullable().meta({
    description: "The column OGC API Features and the item API use as feature id; null: none.",
  }),
  attachments: z.strictObject({ enabled: z.boolean(), private: z.boolean() }).meta({
    description:
      "Whether the features can have photos and PDFs (D-186), and whether only signed-in people who read the layer themselves see them: not visitors, map keys or shared maps.",
  }),
  thumbnailUrl: z.string().nullable().meta({
    description:
      "`/pub/thumbnails/<id>`, relative to the app's URL, or null. It answers only while the layer is public (D-123).",
  }),
  remote: z.union([RemoteSourceSchema, RemoteSourceSummarySchema]).optional().meta({
    description:
      "Remote layers only: the source for admins, only the protocol and the proxy flag for others.",
  }),
  build: z
    .strictObject({
      id: Uuid,
      tileEncoding: z.enum(["image", "dem"]),
      encoding: DemEncodingJson.nullable(),
      minZoom: z.number().int(),
      maxZoom: z.number().int(),
      sizes: z.strictObject({ cog: z.number(), tiles: z.number().nullable() }),
    })
    .nullable()
    .optional()
    .meta({
      description:
        "Uploaded rasters only: the current build's tile and value encoding and its file sizes, in bytes (D-102, D-103).",
    }),
};

/**
 * The one layer object of /api (`LayerView`, D-111): every response holding a
 * layer holds this, for the caller, with what they may do with it (D-085, D-099).
 */
export const LayerSchema = named(
  "Layer",
  "A layer, as the caller sees it: with how much of it they read and whether they may export and edit it. Every response holding a layer holds this object.",
  z.strictObject({
    ...layerShape,
    access: z.enum(["whole", "rows"]).nullable().meta({
      description: "`whole`, or `rows` when row rules limit the caller; null for admins.",
    }),
    canExport: z.boolean(),
    canEdit: z.boolean().meta({
      description:
        "The caller may edit the layer's features now: an admin, or an editor or publisher in a team with `write`, and `editBlock` is null (D-125).",
    }),
    editBlock: z
      .enum(["not_upload", "no_feature_id", "replace_active", "locked", "paused", "has_recipe"])
      .nullable()
      .meta({
        description:
          "Why the layer cannot be edited now: `not_upload` (a remote or raster layer), `no_feature_id`, `replace_active` (its data is being replaced), or for a registered table `locked` (no admin has allowed it, D-192) and `paused` (the table doesn't allow it any more). `has_recipe`: it is made from other layers (D-253). Null when it can.",
      }),
    editing: z
      .strictObject({
        add: z.boolean(),
        delete: z.boolean(),
        shape: z.boolean(),
        readOnlyFields: z.array(z.string()),
      })
      .nullable()
      .meta({
        description:
          "What can be done with the layer's features (D-192): in a registered table they can be changed, not added or deleted, and some fields or the shape may be read-only. Null with an `editBlock`.",
      }),
    canManage: z.boolean().meta({
      description:
        "The caller manages the layer (D-169): an admin, or a publisher in a team with `manage` on it.",
    }),
    canMakePublic: z.boolean().meta({
      description:
        "The caller may make the layer public, or private again (D-170): an admin, or a publisher in a team that manages it and may make its layers public.",
    }),
    managedBy: z.array(z.strictObject({ id: Uuid, name: z.string() })).meta({
      description:
        "The teams with `manage` on the layer, by name: all of them for admins, only the caller's own for others.",
    }),
    canDownloadOriginal: z.boolean().meta({
      description:
        "The caller may download the uploaded file (`GET /layers/{id}/upload/download`, D-101): an admin, or a publisher in the upload's team who manages every layer made from it. False for a layer that wasn't uploaded.",
    }),
    styles: z.array(StyleSchema).optional().meta({
      description:
        "The layer's styles, the default first: only in the list, and only with `include=styles` (D-226).",
    }),
    dataSize: z
      .strictObject({
        features: z.number().int().meta({ description: "Rows of the table, so features." }),
        bytes: z.number().int().meta({
          description: "What the rows take on disk, without the table's indexes.",
        }),
      })
      .nullable()
      .meta({
        description:
          "How large the table of a vector layer is, as PostgreSQL last estimated it (the figures of ANALYZE, never a count). A large layer in `live` mode is slow or empty when seen whole; publishing it makes it fast. Null for raster and remote layers, for a table that was never analysed, a view or a foreign table, and for a caller whom row rules limit.",
      }),
    hasRowRules: z.boolean().meta({
      description:
        "A team has a row rule on the layer, which caching or publishing it would remove (D-055). Said only to a caller who manages the layer: false for everyone else.",
    }),
    hasRecipe: z.boolean().meta({
      description:
        "The layer is made from other layers (D-253), so its features and fields can't be changed here. Part of an experimental feature.",
    }),
  }),
);

/** A layer's read permission for a team (`PermissionJson`). */
const LayerPermissionSchema = named(
  "LayerPermission",
  "A team's permission to read a layer, with its row rule and whether the team may also export and edit it.",
  z.strictObject({
    id: Uuid,
    teamId: Uuid,
    teamName: z.string(),
    layerId: Uuid,
    layerSlug: z.string(),
    layerTitle: z.string(),
    rowFilter: RowRuleJson.nullable().meta({ description: "Null: the whole layer." }),
    export: z.boolean(),
    write: z.boolean().meta({
      description: "The team may also edit the layer's features, within the same row rule (D-125).",
    }),
    manage: z.boolean().meta({
      description:
        "The team's publishers manage the layer (D-169). Only with the whole layer, never with a row rule.",
    }),
    rowFilterText: z.string().nullable().meta({ description: "The rule in plain words." }),
    ruleFits: z.boolean().meta({
      description:
        "False when the row rule no longer fits the layer's columns (D-132): the team is denied the layer until the rule is fixed or a refresh removes it.",
    }),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  }),
);

const LayerBody = z.strictObject({ layer: LayerSchema });
const JobAccepted = z.strictObject({ job: JobSchema });
const LAYER_ID = { id: "The layer's id." };
const layerNotFound = { status: 404, code: "layer_not_found", when: "No such layer." } as const;
const rowRulesPresent = {
  status: 409,
  code: "row_rules_present",
  when: "The change removes the layer's row rules and `dropRowRules` is not true. The answer lists the `teams` concerned (D-086).",
} as const;
const rowRuleAdminOnly = {
  status: 403,
  code: "row_rule_admin_only",
  when: "The change would remove a team's row rule, and the user is not an admin: refused whatever the request allows (D-169).",
} as const;
const strayTeams = {
  status: 400,
  code: "invalid_body",
  when: "`wholeLayerRead` names a team without a row rule on the layer (`teamIds`).",
} as const;
const rasterAlwaysPublished = {
  status: 409,
  code: "raster_always_published",
  when: "The layer is an uploaded raster: always published (D-105).",
} as const;

export const layerDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/sources/postgis",
    operationId: "listPostgisSources",
    tag: "Layers",
    summary: "List PostGIS tables to register",
    description: `Tables, views and materialized views with a geometry column that ${APP_NAME}'s database role can read: what the database owner has granted. ${APP_NAME}'s own schemas are left out.`,
    auth: "admin",
    stability: "stable",
    responses: {
      200: {
        description: "The tables, by schema and name.",
        schema: z.strictObject({
          tables: z.array(
            z.strictObject({
              schema: z.string(),
              table: z.string(),
              kind: z.enum([
                "table",
                "partitioned_table",
                "view",
                "materialized_view",
                "foreign_table",
              ]),
              geometryColumns: z.array(
                z.strictObject({
                  name: z.string(),
                  type: z.string(),
                  srid: z.number().int().meta({ description: "0 when the column has none." }),
                }),
              ),
              primaryKey: z.array(z.string()).meta({ description: "Empty when there is none." }),
              attributes: z.array(z.strictObject({ name: z.string(), type: z.string() })),
              estimatedRows: z
                .number()
                .int()
                .meta({ description: "The planner's estimate; -1 if never analysed." }),
            }),
          ),
        }),
      },
    },
  },
  {
    method: "get",
    path: "/layers",
    operationId: "listLayers",
    tag: "Layers",
    summary: "List layers",
    description:
      "An admin sees every layer; any other user only the layers their teams can read (D-085). Sorted by title by default; one page with `limit`, every match without it (D-143). Empty parameters count as absent.",
    auth: "user",
    stability: "stable",
    query: LayerListQuery,
    responses: {
      200: {
        description: "The layers (one page with `limit`), and how many match.",
        schema: z.strictObject({ layers: z.array(LayerSchema), total: Total }),
      },
    },
  },
  {
    method: "post",
    path: "/layers",
    operationId: "registerLayer",
    tag: "Layers",
    summary: "Register a PostGIS table",
    description: `Makes a layer from a table or view ${APP_NAME} can read. The table is never changed (rule 1). The layer starts live and private, with a starting style.`,
    auth: "admin",
    stability: "stable",
    body: RegisterBody,
    bodyExamples: {
      "A table": { schema: "public", table: "parks", title: "City parks" },
      "A view without a primary key": {
        schema: "planning",
        table: "zoning_current",
        geometryColumn: "geom",
        primaryKey: "zone_id",
      },
    },
    responses: {
      201: {
        description:
          "The new layer. `keyCheck` says whether the `primaryKey` of a view was found unique.",
        schema: z.strictObject({
          layer: LayerSchema,
          keyCheck: z.enum(["unique", "not_checked"]).nullable().meta({
            description:
              "For a view, materialized view or foreign table: `unique` when no value of `primaryKey` repeats, `not_checked` when counting took too long, so that it may still repeat. Null for a table, whose primary key says so.",
          }),
        }),
      },
    },
    errors: [
      {
        status: 422,
        code: "key_not_unique",
        when: "The `primaryKey` named for a view, materialized view or foreign table repeats a value or is empty in a row; `message` says in how many.",
      },
      {
        status: 400,
        code: "geometry_column_required",
        when: "The table has more than one geometry column; `message` lists them.",
      },
      { status: 422, code: "geometry_column_not_found", when: "No such geometry column." },
      {
        status: 400,
        code: "primary_key_required",
        when: "A view, materialized view or foreign table without a valid `primaryKey`: name a column with unique values.",
      },
      {
        status: 400,
        code: "primary_key_mismatch",
        when: "`primaryKey` is not the table's primary key; `message` names it.",
      },
      {
        status: 422,
        code: "table_not_found",
        when: `No such table with a geometry column that ${APP_NAME} can read.`,
      },
      { status: 409, code: "already_registered", when: "The table is already a layer." },
      { status: 422, code: "srid_unknown", when: "The geometry column has no SRID in its type." },
      { status: 422, code: "composite_primary_key", when: "The primary key has several columns." },
      {
        status: 422,
        code: "primary_key_missing",
        when: `The table has no primary key; ${APP_NAME} never adds one (rule 1).`,
      },
    ],
  },
  {
    method: "get",
    path: "/layers/:id",
    operationId: "getLayer",
    tag: "Layers",
    summary: "Get a layer",
    description: "A user who is not an admin gets 404 for a layer their teams cannot read (D-085).",
    auth: "user",
    stability: "stable",
    params: LAYER_ID,
    responses: {
      200: { description: "The layer.", schema: LayerBody },
    },
    errors: [
      {
        status: 404,
        code: "layer_not_found",
        when: "No such layer, or one the caller cannot read.",
      },
    ],
  },
  {
    method: "patch",
    path: "/layers/:id",
    operationId: "updateLayer",
    tag: "Layers",
    summary: "Change a layer",
    description: [
      "Changes the given fields only.",
      "",
      "- A new zoom range changes tile contents: it bumps the revision.",
      "- `mode`: `live` or `cached`; a layer becomes `published` through `POST /api/layers/{id}/publish`. Leaving `published` supersedes the build.",
      "- Switching to `cached`, or making the layer public, removes its row rules: only with `dropRowRules: true`. Teams in `wholeLayerRead` keep whole-layer read; the others lose access (D-086).",
      "- `featureIdColumn` and `timeAttribute` must be among the candidates of `GET /api/layers/{id}/feature-settings`; null resets them.",
      "- `searchAttributes` (D-134): at most 10 of the layer's text attributes, the `searchCandidates`; an empty list stops the layer being searched. No revision bump.",
      "- `fields` (D-158) replaces the whole list; `[]` clears it. Send the list as you read it in `previousFields`, so that a change made by someone else meanwhile is not undone. In order, at most one entry per attribute. `popupTitle` is an attribute, or null. Both only change how the layer is shown: a field with `popup: false` is still in the tiles, the API and exports. No revision bump. Labels and descriptions of a public layer are public, and so are the labels of its choices. A field's `rules` (D-180) are checked when a feature is added or changed, never for a file or for rows that are already there.",
      "- Leaving cached mode, or a new zoom range while cached, queues a purge of the old tiles.",
      "- `keywords` and `contact` are catalogue metadata (D-122): no revision bump. `keywords` replaces the list.",
      "- `attachments` (D-186): `enabled` lets the features of an uploaded layer have photos and PDFs; turning it off hides them and keeps them. `private` keeps them from visitors, map keys and shared maps. No revision bump; a published layer may be built again once, so that its popups can show them.",
    ].join("\n"),
    auth: "manage",
    stability: "stable",
    keyRefused:
      "With an API key: `visibility`, `dropRowRules` or `wholeLayerRead` in the body, whatever else it holds; a change that would remove a row rule; `attachments` with `private: false`, or with `enabled: true` where they aren't private after the change.",
    params: LAYER_ID,
    body: UpdateBody,
    responses: { 200: { description: "The changed layer.", schema: LayerBody } },
    errors: [
      strayTeams,
      { status: 400, code: "invalid_title", when: "The title is empty." },
      {
        ...madeByRecipe,
        when: "`attachments.enabled` for a layer that is made from other layers.",
      },
      {
        status: 409,
        code: "attachments_not_supported",
        when: "`attachments` for a layer that is not from an upload or has no feature id.",
      },
      {
        status: 409,
        code: "schedule_set",
        when: "Attachments are turned on for a layer with a schedule that loads a file: a reload would remove them.",
      },
      {
        status: 409,
        code: "attachments_exist",
        when: "`featureIdColumn` changes while the features have attachments. `count` says how many.",
      },
      {
        status: 409,
        code: "import_active",
        when: "Attachments are turned off, or `featureIdColumn` changes, while photos from a zip are being added (D-190).",
      },
      {
        status: 409,
        code: "layer_busy",
        when: "Attachments are turned on for a published layer that must be built again for it, while its fields are being changed.",
      },
      {
        status: 400,
        code: "invalid_zoom_range",
        when: "Not 0 <= minZoom <= maxZoom <= 24.",
      },
      {
        status: 400,
        code: "invalid_cache_max_age",
        when: "Not a whole number of seconds from 60 to 2,592,000.",
      },
      { status: 400, code: "use_publish", when: "`mode` is `published`." },
      {
        status: 409,
        code: "mode_not_supported",
        when: "`cached` for a layer that is not a vector layer from a table or an upload.",
      },
      {
        status: 400,
        code: "invalid_feature_id_column",
        when: "The column cannot be the feature id; `message` lists those that can.",
      },
      {
        status: 400,
        code: "invalid_time_attribute",
        when: "The attribute is not a registered date or timestamp.",
      },
      {
        status: 400,
        code: "invalid_search_attributes",
        when: "An attribute is not a registered text attribute, or is listed twice (D-134).",
      },
      {
        status: 400,
        code: "invalid_fields",
        when: "An unknown attribute, the geometry column or a duplicate; a text or number outside its limits; a `format` or `display` that does not suit the attribute's type; `rules` that don't suit it, contradict each other, or are for the feature id or a layer that isn't from an upload (D-180); or a layer that is not a vector layer from a table or an upload. `attribute` names the attribute, where one is to blame.",
      },
      {
        status: 400,
        code: "invalid_popup_title",
        when: "Not an attribute of the layer, or a layer that is not a vector layer from a table or an upload.",
      },
      {
        status: 403,
        code: "make_public_required",
        when: "A publisher changes `visibility`, and none of their teams that manage the layer may make its layers public (D-170).",
      },
      { ...rasterAlwaysPublished, when: "A mode change of an uploaded raster (D-105)." },
      {
        status: 409,
        code: "fields_changed",
        when: "A field that the settings name was renamed or removed while they were being saved (D-178), or `previousFields` are not the layer's: its `fields` were changed since they were read.",
      },
      {
        status: 413,
        code: "fields_too_large",
        when: `\`fields\` take more than ${MAX_FIELDS_BYTES / 1024} KB as JSON.`,
      },
      rowRulesPresent,
      rowRuleAdminOnly,
    ],
  },
  {
    method: "put",
    path: "/layers/:id/listing",
    operationId: "setLayerListing",
    tag: "Layers",
    summary: "List a public layer in the catalogue, or don't",
    description:
      "A layer that isn't listed stays public, and out of the catalogue, the sitemap and search engines (D-208). What an admin makes public is listed at once; a publisher's layer waits for an admin. Making the layer private takes it out.",
    auth: "admin",
    stability: "stable",
    params: LAYER_ID,
    body: ListingBody,
    responses: { 200: { description: "The layer.", schema: LayerBody } },
    errors: [layerNotFound, { status: 409, code: "not_public", when: "The layer is private." }],
  },
  {
    method: "delete",
    path: "/layers/:id",
    operationId: "deleteLayer",
    tag: "Layers",
    summary: "Delete a layer",
    description:
      "Removes the layer, its styles and permissions. A registered table is never touched (rule 1). An uploaded layer's table is dropped by a job. Builds are deleted after the grace period (D-052). The uploaded file is kept, unless `deleteUpload` names it (D-156): the panel names it unless the person asks to keep the file. A file that no layer uses can be deleted later with `DELETE /api/uploads/{id}`, and goes by itself after `KARTA_UNUSED_UPLOAD_DAYS` days where that is set (D-258).",
    auth: "manage",
    stability: "stable",
    keyRefused: "With an admin's API key, when a team has a row rule on the layer.",
    params: LAYER_ID,
    query: DeleteQuery,
    responses: {
      200: {
        description: "Deleted.",
        schema: z.strictObject({
          uploadDeleted: z.boolean().nullable().meta({
            description:
              "Whether the uploaded file was deleted too; null without `deleteUpload`. False when it could not be: `DELETE /api/uploads/{id}` can try again.",
          }),
        }),
      },
    },
    errors: [
      {
        status: 409,
        code: "not_uploaded",
        when: "The layer wasn't made from an upload, and the user is not an admin (D-169).",
      },
      {
        status: 409,
        code: "layer_in_use",
        when: "Other people's maps use the layer, and the user is not an admin. `otherMaps` says how many.",
      },
      rowRuleAdminOnly,
      {
        status: 409,
        code: "upload_changed",
        when: "`deleteUpload` is not the upload the layer's data comes from: the data was replaced, or the layer has none. Nothing is deleted.",
      },
      {
        status: 409,
        code: "upload_in_use",
        when: "With `deleteUpload`: other layers came from the same file, or a job that reads it is queued or running. Nothing is deleted. The answer lists the other `layers` (`id`, `slug`, `title`); the list is empty when only a job uses the file.",
      },
    ],
  },
  {
    method: "get",
    path: "/layers/:id/feature-settings",
    operationId: "getLayerFeatureSettings",
    tag: "Layers",
    summary: "Get feature id, time and search settings",
    description:
      "The settings, with the columns that may be chosen for each (D-088, D-089, D-134).",
    auth: "manage",
    stability: "internal",
    params: LAYER_ID,
    responses: {
      200: {
        description: "The settings and their candidates.",
        schema: z.strictObject({
          featureIdColumn: z.string().nullable(),
          timeAttribute: z.string().nullable(),
          searchAttributes: z.array(z.string()),
          effectiveFeatureId: z.string().nullable(),
          idCandidates: z.array(z.string()),
          timeCandidates: z.array(z.string()),
          searchCandidates: z.array(z.string()),
        }),
      },
    },
  },
  {
    method: "post",
    path: "/layers/:id/refresh",
    operationId: "refreshLayer",
    tag: "Layers",
    summary: "Refresh a layer",
    description: `Bumps the revision, so clients and caches fetch its tiles again (D-051). Use it after changing the data outside ${APP_NAME}. A cached layer's old tiles are purged by a job. A vector layer also reads its table's columns, geometry type, SRID and extent again, so a column added later reaches tiles and features (D-132). The body may be empty.`,
    bodyOptional: true,
    auth: "manage",
    stability: "stable",
    keyRefused: "With an admin's API key, when the refresh would remove a row rule.",
    params: LAYER_ID,
    body: RefreshBody,
    responses: {
      200: {
        description: "The layer, with its new revision, and what changed in its columns.",
        schema: z.strictObject({
          layer: LayerSchema,
          columns: RefreshedColumnsSchema,
          keyCheck: z.enum(KEY_CHECKS).nullable().meta({
            description:
              "For a layer read from a view, materialized view or foreign table: whether its key still tells the rows apart. `repeats` is a warning: popups and selections can show the wrong feature until the view is corrected. `not_checked`: counting took too long. Null for other layers.",
          }),
        }),
      },
    },
    errors: [
      {
        status: 409,
        code: "columns_no_longer_fit",
        when: "A row rule, the feature-id column or the time attribute uses a column the table no longer has. With `allowDroppedColumns`, those permissions are deleted and the settings reset (fail closed).",
      },
      {
        status: 409,
        code: "geometry_family_changed",
        when: "The geometry column now holds another family (point, line, polygon).",
      },
      {
        status: 409,
        code: "source_unreadable",
        when: "The table or its geometry column is gone, or Karta's read access was revoked.",
      },
      { status: 409, code: "not_refreshable", when: "The layer is a remote layer." },
      rowRuleAdminOnly,
    ],
  },
  {
    method: "get",
    path: "/layers/:id/cache",
    operationId: "getLayerCache",
    tag: "Layers",
    summary: "Get tile cache statistics",
    description: "Counted from the cache when asked (D-075).",
    auth: "manage",
    stability: "internal",
    params: LAYER_ID,
    responses: {
      200: {
        description: "The statistics.",
        schema: z.strictObject({
          cache: z.strictObject({
            tiles: z.number().int().meta({ description: "Tiles of any revision." }),
            bytes: z.number(),
            currentTiles: z.number().int().meta({
              description: "Tiles of the current revision still fresh; 0 unless cached.",
            }),
            oldest: Timestamp.nullable(),
            newest: Timestamp.nullable(),
            lastPurge: JobSchema.nullable(),
          }),
        }),
      },
    },
  },
  {
    method: "delete",
    path: "/layers/:id/cache",
    operationId: "emptyLayerCache",
    tag: "Layers",
    summary: "Empty the tile cache",
    description:
      "Queues a purge of every cached tile of the layer, or returns the purge already queued. It only frees space: tiles are drawn again on request (D-076).",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    responses: { 202: { description: "The purge job.", schema: JobAccepted } },
    errors: [rasterAlwaysPublished],
  },
  {
    method: "post",
    path: "/layers/:id/publish",
    operationId: "publishLayer",
    tag: "Layers",
    summary: "Publish a layer",
    description:
      "Queues a build of the layer into a PMTiles file, or returns the build already queued. The layer becomes `published` when the build succeeds (D-078). Row rules go now, as for cached mode (D-086). The body may be empty.",
    bodyOptional: true,
    auth: "manage",
    stability: "stable",
    keyRefused:
      "With an API key: `dropRowRules` or `wholeLayerRead`, or, an admin's, when a team has a row rule on the layer.",
    params: LAYER_ID,
    body: PublishBody,
    responses: { 202: { description: "The build job.", schema: JobAccepted } },
    errors: [
      strayTeams,
      {
        status: 400,
        code: "invalid_max_zoom",
        when: "`maxZoom` is outside the layer's zoom range, or above 16. Default: 14, within the range.",
      },
      {
        status: 409,
        code: "mode_not_supported",
        when: "Not a vector layer from a table or an upload.",
      },
      rasterAlwaysPublished,
      {
        status: 409,
        code: "layer_busy",
        when: "A change of the layer's fields is queued or running (D-178).",
      },
      rowRulesPresent,
      rowRuleAdminOnly,
    ],
  },
  {
    method: "get",
    path: "/layers/:id/builds",
    operationId: "listLayerBuilds",
    tag: "Layers",
    summary: "List a layer's builds",
    description:
      "The 20 newest builds, the current one, and the build job to show: one queued or running, else the newest if it failed or was cancelled after the newest build.",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    responses: {
      200: {
        description: "The builds.",
        schema: z.strictObject({
          builds: z.array(
            z.strictObject({
              id: Uuid,
              format: z.enum(["pmtiles", "cog"]),
              size: z
                .number()
                .meta({ description: "Bytes of the PMTiles file, or of a raster's COG." }),
              tilesSize: z.number().nullable().meta({
                description: "Bytes of a raster's display tiles; null for vector builds.",
              }),
              tileEncoding: z.enum(["image", "dem"]).nullable(),
              encoding: DemEncodingJson.nullable(),
              minZoom: z.number().int(),
              maxZoom: z.number().int(),
              bounds: z.array(z.number()).nullable(),
              jobId: Uuid.nullable(),
              createdAt: Timestamp,
              supersededAt: Timestamp.nullable(),
            }),
          ),
          currentBuildId: Uuid.nullable(),
          activeJob: JobSchema.nullable(),
        }),
      },
    },
  },
  {
    method: "get",
    path: "/layers/:id/files",
    operationId: "listLayerFiles",
    tag: "Layers",
    summary: "List the files of a layer's data",
    description:
      "The files the layer's data came from, newest first, up to 50: one entry per succeeded `vector_ingest` or `raster_build` of the layer (D-116). A layer registered from a table has none. An earlier file can be uploaded again to replace the data with it.",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    responses: {
      200: {
        description: "The files.",
        schema: z.strictObject({
          files: z.array(
            z.strictObject({
              jobId: Uuid,
              type: z.enum(["vector_ingest", "raster_build"]),
              action: z.enum(["load", "replace", "reprocess"]).meta({
                description:
                  "load: the first load; replace: a new file replaced the data; reprocess: a raster built again from the same file.",
              }),
              uploadId: Uuid.nullable(),
              filename: z
                .string()
                .nullable()
                .meta({ description: "The name as given; null once the upload is gone." }),
              size: z
                .number()
                .int()
                .nullable()
                .meta({ description: "Bytes; null once the upload is gone." }),
              finishedAt: Timestamp,
              current: z.boolean().meta({
                description:
                  "The file the layer's data comes from now: the newest entry with the layer's upload.",
              }),
            }),
          ),
        }),
      },
    },
  },
  {
    method: "post",
    path: "/layers/:id/reprocess",
    operationId: "reprocessRaster",
    tag: "Layers",
    summary: "Reprocess an uploaded raster",
    description:
      "Queues a build of the raster from its upload with new settings, checked against its inspection (D-103). The new build replaces the current one when it succeeds.",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    body: ReprocessBody,
    responses: { 202: { description: "The build job.", schema: JobAccepted } },
    errors: [
      {
        status: 400,
        code: "invalid_settings",
        when: "The settings do not fit the raster; `problems` lists why.",
      },
      { status: 409, code: "layer_not_raster", when: "Not an uploaded raster layer." },
      { status: 409, code: "no_upload", when: "The raster's upload is gone." },
      { status: 409, code: "build_active", when: "A build of the raster is queued or running." },
      tooManyLoads,
    ],
  },
  {
    method: "get",
    path: "/layers/:id/permissions",
    operationId: "listLayerPermissions",
    tag: "Layers",
    summary: "List a layer's permissions",
    description:
      "The teams that may read the layer, by team name, and whether a row rule can be added now.",
    auth: "admin",
    stability: "stable",
    params: LAYER_ID,
    responses: {
      200: {
        description: "The permissions.",
        schema: z.strictObject({
          permissions: z.array(LayerPermissionSchema),
          rowRules: z.strictObject({
            allowed: z.boolean(),
            reason: z.enum(["not_live", "public", "build_active", "not_vector"]).nullable().meta({
              description: "Why a row rule cannot be added now; null when it can (D-043).",
            }),
          }),
        }),
      },
    },
    errors: [layerNotFound],
  },
  {
    method: "put",
    path: "/layers/:id/permissions/:teamId",
    operationId: "putLayerPermission",
    tag: "Layers",
    summary: "Let a team read a layer",
    description:
      'Gives the team read access, with a row rule or (`rowFilter: null`) the whole layer. `export: true` lets it export too, with the same rule; `false` takes that away; absent leaves it. `write` does the same for editing features (D-125), on layers loaded from an upload only, and `manage` for its publishers managing the layer (D-169), on any layer but only without a row rule: a new rule takes `manage` away. Row rules apply in live mode only, to private vector layers from a table or an upload (D-043).\n\nA row rule is for that team only. A public map that shows the layer goes on showing every row to everyone (D-170). `GET /layers/{id}/maps` names those maps beforehand (`opensLayer`), and `publicMaps: "makePrivate"` makes them private in the same step (D-225). Karta never does that by itself.',
    auth: "admin",
    stability: "stable",
    params: { ...LAYER_ID, teamId: "The team's id." },
    body: PermissionBody,
    responses: {
      200: {
        description: "The permission.",
        schema: z.strictObject({
          permission: LayerPermissionSchema,
          publicMaps: z
            .array(z.strictObject({ id: Uuid, slug: z.string(), title: z.string() }))
            .meta({
              description:
                "With a row rule: the public maps that still read the layer whole for everyone, because an admin or a managing team opened it there (D-170). Make them private or take the layer off to close them. Empty without a rule.",
            }),
          madePrivate: z
            .array(z.strictObject({ id: Uuid, slug: z.string(), title: z.string() }))
            .meta({
              description:
                'The maps that `publicMaps: "makePrivate"` made private with the rule (D-225). Empty otherwise.',
            }),
          madeLayers: z.array(LayerRefSchema).meta({
            description:
              "With a row rule: the layers made from this one, and from those in turn (D-253). They still hold every row, with permissions of their own. Those made from it directly are no longer made again. Empty without a rule, and without such layers.",
          }),
        }),
      },
    },
    errors: [
      {
        status: 400,
        code: "invalid_row_rule",
        when: "The rule does not fit the layer's attributes; `errors` says why.",
      },
      {
        status: 409,
        code: "not_editable",
        when: "`write: true` on a layer that is not from an upload or has no feature id.",
      },
      layerNotFound,
      { status: 404, code: "team_not_found", when: "No such team." },
      {
        status: 409,
        code: "row_rule_not_allowed",
        when: "A row rule cannot be added now; `reason` says why, as in the list.",
      },
      {
        status: 409,
        code: "manage_needs_whole_read",
        when: "`manage: true` with a row rule.",
      },
    ],
  },
  {
    method: "delete",
    path: "/layers/:id/permissions/:teamId",
    operationId: "deleteLayerPermission",
    tag: "Layers",
    summary: "Stop a team reading a layer",
    description:
      "Removes the team's read permission and, with it, its export, write and manage permissions.",
    auth: "admin",
    stability: "stable",
    params: { ...LAYER_ID, teamId: "The team's id." },
    responses: { 204: { description: "Removed, or there was none." } },
    errors: [
      layerNotFound,
      { status: 404, code: "team_not_found", when: "The team id is not a UUID." },
    ],
  },
];
