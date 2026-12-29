import {
  LayerInteractionSchema,
  type MapDesign,
  MapDesignSchema,
} from "@karta/job-types/map-design";
import { BELOW } from "@karta/job-types/map-scene";
import type { RowRule } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { Keywords } from "../catalogue/keywords.js";
import { apiErrorResponse, errorJson } from "../errors.js";
import { MAX_MAP_GROUP_TITLE, MAX_MAP_GROUPS } from "../maps/arrange.js";
import { badAddress } from "../maps/design.js";
import { mapActor, type UnreadableLayers } from "../maps/readable.js";
import {
  canEditMap,
  canEditMapWithoutClosed,
  canMakeMapPublic,
  MAP_SLUG,
  MAX_MAP_DESCRIPTION,
  MAX_MAP_LAYERS,
  MAX_MAP_SLUG,
  MAX_MAP_TITLE,
  type MapActor,
  type MapService,
  type MapTeamJson,
  type MapVisibility,
  type TeamUnreadable,
} from "../maps/service.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { LayerStyleSpec } from "../registry/starting-styles.js";
import { RowRuleJson } from "./layers.js";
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

/** Web Mercator's latitude limit, as the contract rounds it. */
const MAX_LAT = 85.06;

const title = z.string().trim().min(1).max(MAX_MAP_TITLE);
const description = z
  .string()
  .max(MAX_MAP_DESCRIPTION)
  .transform((v) => v.trim() || null)
  .nullable();
const slug = z.string().max(MAX_MAP_SLUG).regex(MAP_SLUG, "lower case letters, digits and dashes");
const id = z.string().min(1).max(100);

export const MapView = z.strictObject({
  center: z.tuple([z.number().min(-180).max(180), z.number().min(-MAX_LAT).max(MAX_LAT)]),
  zoom: z.number().min(0).max(24),
  bearing: z.number().min(-180).max(180),
  pitch: z.number().min(0).max(85),
});

/** Lower case, as the database gives it back: a layer names its group by it. */
const groupId = z.uuid().toLowerCase();

/** A group of layers on a map (D-174). */
const MapGroupInput = z.object({
  id: groupId.meta({ description: "Made by the client; unique within the map." }),
  title: z.string().trim().min(1).max(MAX_MAP_GROUP_TITLE),
  folded: z.boolean(),
});

/** One layer of a saved map. Read-only fields of responses (layer, styleName) are ignored. */
const MapLayer = z.object({
  layerId: id,
  styleId: id.nullable(),
  visible: z.boolean(),
  opacity: z.number().min(0).max(1),
  groupId: groupId.nullable().optional().meta({
    description: "One of `groups` (D-174); null or absent for none.",
  }),
  // Checked against the layer by the service (invalid_filter, filter_not_supported).
  filter: RowRuleJson.nullable().optional().meta({
    description:
      "The rows the map shows of the layer (D-175), a row rule; null or absent for all. For display only: who reads the map can still read the others.",
  }),
  interaction: LayerInteractionSchema.nullable().optional().meta({
    description:
      "What a click on its features and the pointer over them do (D-206); null or absent: a popup with the fields.",
  }),
  // Checked with the layer by the service (invalid_style).
  style: LayerStyleSpec.nullable().optional().meta({
    description:
      "A style of this map alone (D-205), like a layer style's `spec`, instead of `styleId`; null or absent for none. The layer and its other maps stay as they are.",
  }),
  below: z.enum(BELOW).nullable().optional().meta({
    description:
      "Draws the layer under the names or the buildings of a vector basemap (D-205); null or absent: above all of it.",
  }),
});

export const CreateBody = z.strictObject({
  title,
  description: description.optional(),
  layerIds: z.array(id).max(MAX_MAP_LAYERS).optional(),
});

/** The editor's Save (D-069). Other fields of a map response are ignored. */
export const ReplaceBody = z
  .object({
    revision: z.number().int().min(1),
    slug,
    title,
    description: description.optional(),
    // Absent: the map keeps its keywords (D-122).
    keywords: Keywords.optional(),
    basemapId: id.nullable(),
    noBasemap: z.boolean(),
    // Ignored: visibility is set on its own, POST /maps/:id/visibility (D-071).
    // With an API key, one that isn't the map's own is refused (D-172).
    visibility: z.unknown().optional(),
    view: MapView.nullable(),
    layers: z.array(MapLayer).max(MAX_MAP_LAYERS),
    groups: z
      .array(MapGroupInput)
      .max(MAX_MAP_GROUPS)
      .refine((groups) => new Set(groups.map((g) => g.id)).size === groups.length, {
        message: "two groups have the same id",
      })
      .optional()
      .meta({
        description:
          "The groups its layers stand in (D-174), in any order; absent for none. One without a layer is dropped.",
      }),
    design: MapDesignSchema.nullable()
      .optional()
      .refine((design) => design == null || badAddress(design) === null, {
        error: (issue) => `not an address to link to: ${badAddress(issue.input as MapDesign)}`,
      })
      .meta({
        description:
          "How the map's page looks (D-202): its panels and their blocks. Null: as a map without a design; absent: kept as it is.",
      }),
    grantLayers: z.boolean().optional().meta({
      description:
        "An admin confirms that teams the map is shared with may read the added layers whole through it, though they have no permission on them (D-168).",
    }),
  })
  .refine((b) => !(b.noBasemap && b.basemapId !== null), {
    message: "noBasemap and a basemapId cannot go together",
    path: ["basemapId"],
  });

export const PatchBody = z.strictObject(
  {
    title: title.optional(),
    description: description.optional(),
    slug: slug.optional(),
    keywords: Keywords.optional(),
  },
  {
    // A layer's PATCH takes it, so people try it here. Null: the usual message.
    error: (issue) =>
      issue.code === "unrecognized_keys" && issue.keys.includes("visibility")
        ? "visibility is not changed here. Send it to POST /api/maps/{id}/visibility."
        : null,
  },
);

const DuplicateBody = z.strictObject({ title: title.optional() });

const VisibilityBody = z.strictObject({ visibility: z.enum(["public", "private"]) });

const ListingBody = z.strictObject({ listed: z.boolean() });

const invalidBody = (error: z.ZodError) => errorJson("invalid_body", z.prettifyError(error));

/**
 * With `canEdit` and `canMakePublic` for the caller (D-085, D-133, D-170). Teams are listed in full to
 * admins and the owner; another reader sees only their own.
 */
export function forCaller<
  T extends {
    owner: { id: string } | null;
    visibility: MapVisibility;
    activeKeyCount: number;
    teams: MapTeamJson[];
    publishable: boolean;
    publishableWithoutClosed: boolean;
    takenDown: boolean;
  },
>(
  { publishable, publishableWithoutClosed, ...map }: T,
  user: CurrentUser,
): Omit<T, "publishable" | "publishableWithoutClosed"> & {
  canEdit: boolean;
  canEditWithoutClosed: boolean;
  canMakePublic: boolean;
} {
  const ownerId = map.owner?.id ?? null;
  const { visibility, activeKeyCount, takenDown } = map;
  const adminShared = map.teams.some((t) => t.grants);
  const own = new Set(user.teams.map((t) => t.id));
  const teams =
    user.isAdmin || ownerId === user.id ? map.teams : map.teams.filter((t) => own.has(t.id));
  const state = { ownerId, visibility, activeKeyCount, adminShared, publishable, takenDown };
  return {
    ...map,
    teams,
    canEdit: canEditMap(state, user),
    canEditWithoutClosed: canEditMapWithoutClosed({ ...state, publishableWithoutClosed }, user),
    canMakePublic: canMakeMapPublic(state, user),
  };
}

/** What `GET /api/maps` sorts by (D-226). */
const MAP_SORTS = ["title", "updated", "created", "layers", "owner"] as const;

const flag = (yes: string, no: string) =>
  z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .meta({ description: `\`true\`: only ${yes}; \`false\`: only ${no}.` });

/**
 * As the list of layers (D-143), but a parameter the list doesn't know is
 * passed over: it took none before, so it refused none (D-226).
 */
const MapListQuery = z.object({
  q: Search("the title, description or keywords").optional(),
  owner: z.enum(["me", "others"]).optional().meta({
    description: "`me`: only the caller's own maps; `others`: only those of other people.",
  }),
  visibility: anyOf(["private", "public"], "maps with this visibility").optional(),
  listed: flag(
    "maps that are in the catalogue when public (D-208)",
    "those that are left out of it",
  ).optional(),
  editable: flag("maps the caller may change (`canEdit`)", "those the caller may not").optional(),
  sort: sortParam(MAP_SORTS, "-updated").optional(),
  limit: Limit.optional().meta({
    description: "Rows per page, 1 to 200. Without it, every map that matches.",
  }),
  offset: Offset.optional(),
});
type MapListFilter = z.output<typeof MapListQuery>;

interface ListedMap {
  id: string;
  title: string;
  description: string | null;
  keywords: string[];
  visibility: MapVisibility;
  listed: boolean;
  canEdit: boolean;
  layerCount: number;
  owner: { id: string; name: string | null } | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/**
 * Filters, sorts and pages the maps the caller reads, in memory (D-226), as
 * the layers are. Without `sort` they stay as the service ordered them.
 */
function listMaps<T extends ListedMap>(maps: T[], filter: MapListFilter, userId: string) {
  const { q, owner, visibility, listed, editable, sort } = filter;
  const matches = maps.filter(
    (map) =>
      (!owner || (map.owner?.id === userId) === (owner === "me")) &&
      (!visibility || visibility.includes(map.visibility)) &&
      (listed === undefined || map.listed === listed) &&
      (editable === undefined || map.canEdit === editable) &&
      (!q ||
        contains(map.title, q) ||
        contains(map.description, q) ||
        map.keywords.some((keyword) => contains(keyword, q))),
  );
  const time = (value: Date | string) => new Date(value).getTime();
  const key = (map: T): string | number =>
    sort?.field === "title"
      ? map.title.toLocaleLowerCase()
      : sort?.field === "created"
        ? time(map.createdAt)
        : sort?.field === "layers"
          ? map.layerCount
          : sort?.field === "owner"
            ? (map.owner?.name ?? "").toLocaleLowerCase()
            : time(map.updatedAt);
  const sign = sort?.descending ? -1 : 1;
  const sorted = sort
    ? matches.toSorted((a, b) => {
        const ka = key(a);
        const kb = key(b);
        const byKey = ka < kb ? -1 : ka > kb ? 1 : 0;
        return sign * (byKey || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      })
    : matches;
  return { maps: pageOf(sorted, filter.offset ?? 0, filter.limit), total: matches.length };
}

const ShareTeamBody = z.strictObject({ grantLayers: z.boolean().optional() });

/**
 * Saved maps (D-026, D-067 to D-069), under /api. Non-admins read their own
 * maps and public ones, and make, edit and delete their own private maps from
 * layers their teams read (D-085), unless an admin made a map key for the map
 * (D-113). A publisher makes their own map public within D-170.
 */
export function mapRoutes(
  maps: MapService,
  unreadable: UnreadableLayers = async (_, ids) => [...ids],
  teamUnreadable: TeamUnreadable = async (_, ids) => [...ids],
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const limit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json(errorJson("body_too_large", "The map is larger than 1 MB."), 413),
  });
  routes.use("/maps", limit);
  routes.use("/maps/*", limit);

  /** An admin, or someone under the owner rules (D-085): the service looks again when it writes. */
  const actorOf = (user: CurrentUser): MapActor => mapActor(user, unreadable);

  routes.get("/maps", async (c) => {
    const parsed = parseListQuery(c, MapListQuery);
    if ("response" in parsed) return parsed.response;
    const user = c.var.user;
    const list = await maps.list(actorOf(user));
    return c.json(
      listMaps(
        list.map((m) => forCaller(m, user)),
        parsed.data,
        user.id,
      ),
    );
  });

  routes.post("/maps", async (c) => {
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const user = c.var.user;
    const map = await maps.create(body.data, user.id, actorOf(user));
    return c.json({ map: forCaller(map, user) }, 201);
  });

  routes.get("/maps/:id", async (c) => {
    const user = c.var.user;
    return c.json({ map: forCaller(await maps.get(c.req.param("id"), actorOf(user)), user) });
  });

  routes.put("/maps/:id", async (c) => {
    const body = ReplaceBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { visibility, description = null, layers, ...doc } = body.data;
    const user = c.var.user;
    const map = await maps.replace(
      c.req.param("id"),
      {
        ...doc,
        layers: layers.map((l) => ({ ...l, filter: l.filter as RowRule | null | undefined })),
        description,
        ...(user.key ? { visibility } : {}),
      },
      actorOf(user),
    );
    return c.json({ map: forCaller(map, user), warnings: await maps.fieldWarnings(map) });
  });

  routes.patch("/maps/:id", async (c) => {
    const body = PatchBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const user = c.var.user;
    const map = await maps.update(c.req.param("id"), body.data, actorOf(user));
    return c.json({ map: forCaller(map, user) });
  });

  routes.post("/maps/:id/duplicate", async (c) => {
    // An empty body is fine: the title then defaults to "<title> (copy)".
    const raw = await c.req.text();
    let json: unknown = {};
    try {
      json = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      json = undefined;
    }
    const body = DuplicateBody.safeParse(json);
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const user = c.var.user;
    const map = await maps.duplicate(c.req.param("id"), body.data.title, user.id, actorOf(user));
    return c.json({ map: forCaller(map, user) }, 201);
  });

  // Sharing (D-071): not part of the editor's draft, so no revision check.
  routes.post("/maps/:id/visibility", async (c) => {
    const body = VisibilityBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const map = await maps.setVisibility(
      c.req.param("id"),
      body.data.visibility,
      actorOf(c.var.user),
    );
    return c.json({ map: forCaller(map, c.var.user) });
  });

  // In the catalogue or not (D-208): admins only, by the table of requirements.
  routes.put("/maps/:id/listing", async (c) => {
    const body = ListingBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const map = await maps.setListed(c.req.param("id"), body.data.listed, actorOf(c.var.user));
    return c.json({ map: forCaller(map, c.var.user) });
  });

  // Sharing with teams (D-133): admins on any map, an owner on their own.
  routes.put("/maps/:id/teams/:teamId", async (c) => {
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = undefined;
      }
    }
    const body = ShareTeamBody.safeParse(raw);
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const user = c.var.user;
    const map = await maps.shareWithTeam(
      c.req.param("id"),
      c.req.param("teamId"),
      { grantLayers: body.data.grantLayers, userId: user.id },
      teamUnreadable,
      actorOf(user),
    );
    return c.json({ map: forCaller(map, user) });
  });

  routes.get("/maps/:id/teams", async (c) =>
    c.json({
      teams: await maps.teamChoices(c.req.param("id"), teamUnreadable, actorOf(c.var.user)),
    }),
  );

  routes.delete("/maps/:id/teams/:teamId", async (c) => {
    const user = c.var.user;
    const map = await maps.unshareTeam(c.req.param("id"), c.req.param("teamId"), actorOf(user));
    return c.json({ map: forCaller(map, user) });
  });

  routes.delete("/maps/:id", async (c) => {
    await maps.remove(c.req.param("id"), actorOf(c.var.user));
    return c.body(null, 204);
  });

  // The maps a layer is on: for its delete dialog, and for what a row rule doesn't reach (D-225).
  routes.get("/layers/:id/maps", async (c) =>
    c.json(await maps.usingLayer(c.req.param("id"), actorOf(c.var.user))),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A saved view in a response (the input, `MapView`, is the same shape with limits). */
const MapViewSchema = named(
  "MapView",
  "The map's initial view. Null means the view fits the layers.",
  z.strictObject({
    center: z.tuple([z.number(), z.number()]).meta({ description: "[longitude, latitude]" }),
    zoom: z.number(),
    bearing: z.number(),
    pitch: z.number(),
  }),
);

/** The fields of `MapSummaryJson`, and `canEdit`. */
const mapSummaryFields = {
  id: Uuid,
  slug: z.string().meta({ description: "In the map's /pub style URL." }),
  title: z.string(),
  description: z.string().nullable(),
  keywords: z.array(z.string()).meta({ description: "For search and the catalogue (D-122)." }),
  thumbnailUrl: z.string().nullable().meta({
    description:
      "`/pub/thumbnails/<id>`, relative to the app's URL, or null. It answers only while the map is public (D-123).",
  }),
  thumbnailChosen: z.boolean().meta({
    description:
      "Whether someone chose the picture, in the panel or with `PUT /maps/{id}/thumbnail` (D-230): the editor then keeps it at each save. False for a picture the editor took, and for none.",
  }),
  panelThumbnailUrl: z.string().nullable().meta({
    description:
      "`/api/maps/<id>/thumbnail?v=<thumbnail id>`: the same picture for the admin panel, whatever the visibility, to whoever may read the map (D-152); null for none, and for a caller who doesn't read every layer of the map whole.",
  }),
  basemapId: Uuid.nullable().meta({
    description: "The chosen basemap; null for the instance default (or none, see `noBasemap`).",
  }),
  noBasemap: z.boolean().meta({ description: "The map has no basemap at all." }),
  visibility: z.enum(["public", "private"]),
  listed: z.boolean().meta({
    description:
      "A public map is in the catalogue and open to search engines (D-208). Without it, the map opens by its link alone.",
  }),
  takenDown: z.boolean().meta({
    description:
      "An admin made the map private: its owner can't make it public again, only an admin can (D-208).",
  }),
  activeKeyCount: z.number().int().meta({
    description:
      "The map's API keys that are neither revoked nor expired. While there is one, only admins change the map.",
  }),
  view: MapViewSchema.nullable(),
  revision: z.number().int().meta({
    description:
      "Bumped by every change but visibility, keywords alone and the thumbnail. `PUT` names the revision it started from.",
  }),
  owner: Person.nullable().meta({ description: "Who made the map; null once they are deleted." }),
  teams: z
    .array(
      z.strictObject({
        id: Uuid,
        name: z.string(),
        grants: z.boolean().meta({
          description:
            "An admin shared it: through the map the team reads whole the layers it had no permission on then, or when an admin added them (D-168). An owner's share grants nothing.",
        }),
      }),
    )
    .meta({
      description:
        "The teams the map is shared with (D-133), by name. Admins and the owner see them all; another reader only their own teams.",
    }),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  canEdit: z.boolean().meta({
    description:
      "Whether the caller may change the map: an admin, or the owner while it has no active map key (D-113) and no share an admin made (D-133), and it is private or `canMakePublic` is true. An owner may make their map private or delete it whenever no such key or share holds it, also when this is false (D-170).",
  }),
  canEditWithoutClosed: z.boolean().meta({
    description:
      "`canEdit` is false, but only because of layers with `closed`: the owner may save the map (`PUT`) without them (D-170).",
  }),
  canMakePublic: z.boolean().meta({
    description:
      "Whether the caller may make the map public (D-170): an admin, or its owner while it has no active map key and no admin's share, if they are a publisher and every layer on it is public, or managed by a team of theirs with `canMakePublic` and free of row rules.",
  }),
};

/** One layer of a map in a response (`MapLayerJson`). */
export const MapLayerSchema = named(
  "MapLayer",
  "One layer of a map, with its style, visibility and opacity.",
  z.strictObject({
    layerId: Uuid,
    styleId: Uuid.nullable().meta({ description: "Null: the layer's default style." }),
    visible: z.boolean(),
    opacity: z.number().min(0).max(1),
    groupId: Uuid.nullable().meta({ description: "One of the map's `groups` (D-174)." }),
    filter: RowRuleJson.nullable().meta({
      description:
        "The rows the map shows of it (D-175), for display only; null for all, and for a layer hidden from the map's owner.",
    }),
    interaction: LayerInteractionSchema.nullable().meta({
      description:
        "What a click on its features and the pointer over them do (D-206); null: a popup with the fields.",
    }),
    style: LayerStyleSpec.nullable().meta({
      description:
        "A style of this map alone (D-205), drawn instead of `styleId`; null for none, and for a layer hidden from the map's owner.",
    }),
    below: z.enum(BELOW).nullable().meta({
      description: "Under the basemap's names or buildings (D-205); null: above all of it.",
    }),
    filterProblem: z.string().nullable().meta({
      description:
        "Why the filter no longer works, for people: an attribute is gone or changed its type. The map then shows nothing of the layer.",
    }),
    closed: z.boolean().meta({
      description:
        "The map is public but doesn't open this layer, which isn't public (D-170): only those who may read the layer themselves see it on the map.",
    }),
    layer: z.strictObject({
      id: Uuid,
      slug: z.string().nullable(),
      title: z.string().nullable().meta({
        description:
          "Null, with `slug`, `geometryType`, `kind` and `styleName`, for the map's owner when they can't read the layer any more. For anyone else such a layer is left out of the map.",
      }),
      geometryType: z.string().nullable(),
      kind: z.enum(["vector", "raster"]).nullable(),
      visibility: z.enum(["public", "private"]).meta({
        description:
          "A private layer is readable through a public map that an admin, or a publisher who may make the layer public, made public or saved (D-170).",
      }),
    }),
    styleName: z.string().nullable().meta({
      description: "The chosen style's name, or the default style's.",
    }),
  }),
);

export const MapGroupSchema = named(
  "MapGroup",
  "A group of a map's layers (D-174). They stand next to each other in the map's order.",
  z.strictObject({
    id: Uuid,
    title: z.string(),
    folded: z.boolean().meta({ description: "The viewer starts with the group folded." }),
  }),
);

/** A map with its layers (`MapJson`), as every single-map answer gives it. */
export const MapSchema = named(
  "Map",
  "A saved map: layers in order, bottom first, over a basemap.",
  z.strictObject({
    ...mapSummaryFields,
    layers: z.array(MapLayerSchema),
    groups: z.array(MapGroupSchema).meta({
      description: "The groups that hold one of `layers` (D-174), bottom first.",
    }),
    design: MapDesignSchema.nullable().meta({
      description:
        "How its page looks (D-202); null: as a map without a design. It names no layer that is closed to the caller; for the map's owner a `closed` block stands for one about such a layer, and goes back with a save (D-223).",
    }),
  }),
);

const NamedLayer = z.strictObject({
  id: Uuid,
  title: z.string().nullable().meta({
    description: "Null when the map's owner can't read the layer any more.",
  }),
});

const OneMap = z.strictObject({ map: MapSchema });

const UnknownFields = z.array(z.string()).meta({
  description:
    "What was saved but can't work: fields that a style of the map alone, or a chart, number or filter on its page, reads and the layer doesn't have (D-237). One sentence for each layer; empty when all is well.",
});

const mapNotFound: ErrorDoc = {
  status: 404,
  code: "map_not_found",
  when: "No such map, or a private map of another user (non-admins).",
};
const notEditable: ErrorDoc = {
  status: 403,
  code: "admin_required",
  when: "A non-admin changes a map that is not their own, has an active map key (D-113), or was shared by an admin (D-133).",
};
const notPublishable: ErrorDoc[] = [
  {
    status: 403,
    code: "make_public_required",
    when: "The map is or would be public, and a layer on it is neither public nor managed by a team of the caller's that may make layers public (D-170).",
  },
  {
    status: 403,
    code: "row_rule_admin_only",
    when: "The map is or would be public, and that bypasses a row rule on one of its layers: only an admin can do it (D-170).",
  },
];
const tooLarge: ErrorDoc = { status: 413, code: "body_too_large", when: "The body is over 1 MB." };
const layerNotFound: ErrorDoc = {
  status: 422,
  code: "layer_not_found",
  when: "A layer does not exist, or (non-admins) none of their teams reads it: the two look the same (D-113).",
};
const duplicateLayer: ErrorDoc = {
  status: 400,
  code: "duplicate_layer",
  when: "A layer is listed twice.",
};

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const mapDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/maps",
    operationId: "listMaps",
    tag: "Maps",
    summary: "List maps",
    description:
      "An admin sees every map. Any other user sees their own maps, public ones and those shared with a team of theirs. Most recently changed first by default; one page with `limit`, every match without it (D-226). Empty parameters count as absent.",
    auth: "user",
    stability: "stable",
    query: MapListQuery,
    responses: {
      200: {
        description: "The maps (one page with `limit`), without their layers, and how many match.",
        schema: z.strictObject({
          total: Total,
          maps: z.array(
            z.strictObject({
              ...mapSummaryFields,
              layerCount: z.number().int(),
              layerTitles: z.array(z.string()).meta({
                description:
                  "The titles of up to 5 of its layers, the top one first, without those the caller may not see.",
              }),
              basemapName: z.string().nullable().meta({
                description: "The basemap the map shows (its own or the default); null for none.",
              }),
            }),
          ),
        }),
      },
    },
  },
  {
    method: "post",
    path: "/maps",
    operationId: "createMap",
    tag: "Maps",
    summary: "Make a map",
    description:
      "Makes a private map owned by the caller, with the given layers in order (bottom first), each with its default style. The slug comes from the title. A non-admin may use only layers their teams read.",
    auth: "user",
    stability: "stable",
    body: CreateBody,
    responses: { 201: { description: "The map.", schema: OneMap } },
    errors: [duplicateLayer, tooLarge, layerNotFound],
  },
  {
    method: "get",
    path: "/maps/:id",
    operationId: "getMap",
    tag: "Maps",
    summary: "Get a map",
    description:
      "A non-admin reads their own maps, public ones and those shared with a team of theirs.",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id." },
    responses: { 200: { description: "The map, with its layers.", schema: OneMap } },
    errors: [mapNotFound],
  },
  {
    method: "put",
    path: "/maps/:id",
    operationId: "saveMap",
    tag: "Maps",
    summary: "Save a whole map",
    description: [
      "The editor's Save (D-069): replaces the map's slug, title, description, basemap, view, layers and groups at once, and bumps the revision. `keywords` and `design`, when given, replace what the map has; absent, they stay.",
      "",
      "`revision` must be the one the editing started from: if someone else saved since, the save is refused. Other fields of a map answer (`layer`, `styleName`, `visibility`, …) may be sent back and are ignored; visibility changes only through `POST /maps/{id}/visibility`.",
      "",
      "A non-admin may save only their own maps with no active map key, and add only layers their teams read. While the map is public, every layer on it, added ones too, must be public or one they could make public (D-170). A layer the public map doesn't open (`closed`) must be taken off. Saving a public map opens its layers again, as `POST /maps/{id}/visibility` does.",
      "",
      "Layers can stand in `groups`, next to each other (D-174). A layer's `filter` chooses the rows the map shows of it (D-175): the client applies it, so it hides nothing from people who read the map. A filter sent back unchanged is kept, also when the layer lost an attribute it names (`filterProblem`). For a layer hidden from the map's owner no filter is kept.",
      "",
      "When an admin adds layers to a map an admin shared with teams, those with no permission on an added layer that isn't public would read it whole through the map. The save is then refused with `share_grants_layers`, naming the `teams` and their `layers`, unless `grantLayers` is true (D-168).",
    ].join("\n"),
    auth: "user",
    stability: "stable",
    keyRefused:
      "With an API key: `visibility` that isn't the map's own, `grantLayers`, a layer added to a map that has a map key, or an added layer that others would read through the map, public or shared. A key's save opens nothing: what a public map opens stays as it was, less the layers taken off.",
    params: { id: "The map's id." },
    body: ReplaceBody,
    responses: {
      200: {
        description: "The saved map.",
        schema: OneMap.extend({ warnings: UnknownFields }),
      },
    },
    errors: [
      {
        status: 400,
        code: "invalid_body",
        when: "`noBasemap` is true and `basemapId` is set, more than 100 layers or 50 groups, two groups with one id, or more than 20 keywords or one longer than 50 characters.",
      },
      duplicateLayer,
      notEditable,
      ...notPublishable,
      mapNotFound,
      {
        status: 409,
        code: "share_grants_layers",
        when: "`teams`, with whom an admin shared the map, would read the `layers` added, and `grantLayers` is not true.",
      },
      {
        status: 409,
        code: "map_changed",
        when: "Someone saved the map since `revision`; reload it.",
      },
      { status: 409, code: "map_slug_taken", when: "Another map uses the slug." },
      tooLarge,
      layerNotFound,
      {
        status: 422,
        code: "style_not_found",
        when: "A `styleId` is not a style of its layer.",
      },
      { status: 422, code: "basemap_not_found", when: "No basemap with `basemapId`." },
      {
        status: 422,
        code: "group_not_found",
        when: "The `groupId` of the layer `layerId` is not in `groups`.",
      },
      {
        status: 422,
        code: "group_split",
        when: "The layers of the group `groupId` are not next to each other.",
      },
      {
        status: 400,
        code: "invalid_filter",
        when: "The filter of the layer `layerId` is not a row rule for it; `path` and `reason` say why.",
      },
      {
        status: 422,
        code: "filter_not_supported",
        when: "Map clients can't answer the filter of the layer `layerId` from its tiles as the database would, or it is a raster or remote layer; `path` and `reason` say why.",
      },
    ],
  },
  {
    method: "patch",
    path: "/maps/:id",
    operationId: "updateMap",
    tag: "Maps",
    summary: "Change a map's title, description, slug or keywords",
    description:
      "A new title, description or slug bumps the revision, so an editor open on the map must reload before saving; keywords alone do not (D-122). A new slug changes the map's /pub style URL. `visibility` is refused here: send it to `POST /maps/{id}/visibility`.",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id." },
    body: PatchBody,
    responses: { 200: { description: "The map.", schema: OneMap } },
    errors: [
      {
        status: 400,
        code: "invalid_body",
        when: "A field is invalid, e.g. more than 20 keywords or one longer than 50 characters.",
      },
      notEditable,
      ...notPublishable,
      mapNotFound,
      { status: 409, code: "map_slug_taken", when: "Another map uses the slug." },
      tooLarge,
    ],
  },
  {
    method: "post",
    path: "/maps/:id/duplicate",
    operationId: "duplicateMap",
    tag: "Maps",
    summary: "Duplicate a map",
    description:
      'Copies a map the caller can read, with its layers, their groups and filters, styles, basemap and view, as a new private map owned by the caller. The body may be empty: the title is then the original\'s with " (copy)". A layer hidden from the caller is left out. A non-admin can copy only a map whose other layers their teams read.',
    auth: "user",
    stability: "stable",
    params: { id: "The map to copy." },
    bodyOptional: true,
    body: DuplicateBody,
    responses: { 201: { description: "The new map.", schema: OneMap } },
    errors: [
      mapNotFound,
      tooLarge,
      {
        status: 422,
        code: "layer_not_found",
        when: "A layer none of the caller's teams reads (non-admins), or a layer, style or basemap deleted while copying (also `style_not_found`, `basemap_not_found`).",
      },
    ],
  },
  {
    method: "post",
    path: "/maps/:id/visibility",
    operationId: "setMapVisibility",
    tag: "Maps",
    summary: "Share or unshare a map",
    description:
      "Anyone can read a public map. Made public by an admin, it opens every layer on it, private ones included, to requests through the map (D-071). Visibility is not part of the editor's draft: it does not bump the revision. A publisher may make their own map public when every layer on it is public, or managed by a team of theirs that may make layers public, and no team has a row rule on one that isn't. It then opens only the layers that weren't public: another team's public layer is read through it only while it stays public (D-170). They edit the public map while all that stays true. An owner may always make their map private, unless it has an active map key or an admin shared it. What an admin makes public is listed in the catalogue; another's map waits for an admin (`PUT /api/maps/{id}/listing`). When an admin makes someone else's map private, only an admin can make it public again (D-208).",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id." },
    body: VisibilityBody,
    responses: { 200: { description: "The map.", schema: OneMap } },
    errors: [
      notEditable,
      ...notPublishable,
      {
        status: 403,
        code: "taken_down",
        when: "An admin made the map private, and its owner makes it public (D-208).",
      },
      mapNotFound,
      tooLarge,
    ],
  },
  {
    method: "put",
    path: "/maps/:id/listing",
    operationId: "setMapListing",
    tag: "Maps",
    summary: "List a public map in the catalogue, or don't",
    description:
      "A map that isn't listed opens for anyone with its link, and stays out of the catalogue, the sitemap and search engines (D-208). Making the map private takes it out.",
    auth: "admin",
    stability: "stable",
    params: { id: "The map's id." },
    body: ListingBody,
    responses: { 200: { description: "The map.", schema: OneMap } },
    errors: [
      mapNotFound,
      { status: 409, code: "not_public", when: "The map is private." },
      tooLarge,
    ],
  },
  {
    method: "put",
    path: "/maps/:id/teams/:teamId",
    operationId: "shareMapWithTeam",
    tag: "Maps",
    summary: "Share a map with a team",
    description:
      "Members of the team then see the map and open it read-only (D-133). Through the map they read each layer as their teams' permissions allow, row rules included. An admin's share also lets them read, whole, the layers the team has no permission on: it is recorded for those layers, and one the team is given a permission on later leaves it, also when that permission goes (D-168). It is refused with `share_grants_layers` unless `grantLayers` is true, and the map is then changed by admins only. The owner of a private map may share it only with a team that reads every layer on it, and their share grants nothing. Not part of the editor's draft: no revision bump. The body may be empty.",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id.", teamId: "The team's id." },
    bodyOptional: true,
    body: ShareTeamBody,
    responses: { 200: { description: "The map.", schema: OneMap } },
    errors: [
      mapNotFound,
      notEditable,
      ...notPublishable,
      { status: 404, code: "team_not_found", when: "No such team." },
      {
        status: 409,
        code: "share_grants_layers",
        when: "An admin's share would let the team read `layers` it can't read now, and `grantLayers` is not true.",
      },
      {
        status: 409,
        code: "team_cannot_read",
        when: "A non-admin owner shares with a team that can't read `layers` on the map.",
      },
    ],
  },
  {
    method: "get",
    path: "/maps/:id/teams",
    operationId: "listMapTeamChoices",
    tag: "Maps",
    summary: "List the teams a map can be shared with",
    description:
      "Every team, whether the map is shared with it (and whether that share grants), and the map's layers the team can't read on its own (D-133). `granted` lists those an admin's share lets it read whole through the map (D-168); `unreadable` the others. An owner can share only with teams whose `unreadable` is empty. Admins and the map's owner.",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id." },
    responses: {
      200: {
        description: "The teams, by name.",
        schema: z.strictObject({
          teams: z.array(
            z.strictObject({
              id: Uuid,
              name: z.string(),
              shared: z.strictObject({ grants: z.boolean() }).nullable(),
              unreadable: z.array(NamedLayer),
              granted: z.array(NamedLayer),
            }),
          ),
        }),
      },
    },
    errors: [mapNotFound, notEditable],
  },
  {
    method: "delete",
    path: "/maps/:id/teams/:teamId",
    operationId: "unshareMapWithTeam",
    tag: "Maps",
    summary: "Stop sharing a map with a team",
    description:
      "Admins, or the map's owner: stopping a share only narrows access (D-133). Removing a share the team doesn't have changes nothing.",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id.", teamId: "The team's id." },
    responses: { 200: { description: "The map.", schema: OneMap } },
    errors: [mapNotFound, notEditable],
  },
  {
    method: "delete",
    path: "/maps/:id",
    operationId: "deleteMap",
    tag: "Maps",
    summary: "Delete a map",
    description:
      "A non-admin may delete only their own maps, and only without an active map key or an admin's share; a public one too, whatever its layers (D-170). The map's API keys are deleted with it.",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id." },
    responses: { 204: { description: "Deleted." } },
    errors: [notEditable, mapNotFound],
  },
  {
    method: "get",
    path: "/layers/:id/maps",
    operationId: "listLayerMaps",
    tag: "Maps",
    summary: "List the maps a layer is in",
    description:
      "The maps the layer is on: those it is removed from when it is deleted, and with `opensLayer` the public ones that show it whole to everyone, whatever its row rules (D-170, D-225). Maps the caller can't read are only counted.",
    auth: "manage",
    stability: "stable",
    params: { id: "The layer's id." },
    responses: {
      200: {
        description: "The maps, by title.",
        schema: z.strictObject({
          maps: z.array(
            z.strictObject({
              id: Uuid,
              slug: z.string(),
              title: z.string(),
              blocksDelete: z.boolean().meta({
                description:
                  "The map is someone else's, so the caller can't delete the layer while it is on it (D-169). Always false for an admin; every map in `otherMaps` does too for a publisher.",
              }),
              opensLayer: z.boolean().meta({
                description:
                  "The map is public and opens the layer to everyone, so it keeps showing it once the layer is private (D-170).",
              }),
            }),
          ),
          otherMaps: z.number().int().meta({
            description: "How many more maps it is in that the caller can't read.",
          }),
          otherOpening: z.number().int().meta({
            description: "How many of `otherMaps` open the layer as `opensLayer` says.",
          }),
        }),
      },
    },
  },
];
