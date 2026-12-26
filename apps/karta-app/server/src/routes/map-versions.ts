import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import { mapActor, type UnreadableLayers } from "../maps/readable.js";
import { MAX_MAP_LAYERS, type MapService, mapToWorkOn } from "../maps/service.js";
import type { MapVersionService } from "../maps/versions.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { forCaller, MapSchema } from "./maps.js";

const RenameBody = z.strictObject({
  name: z.string().trim().min(1).max(100).nullable().meta({
    description: "A version with a name is never deleted by age; null takes the name away.",
  }),
});

const RestoreBody = z.strictObject({
  revision: z.number().int().min(1).meta({
    description: "The map's `revision` as the caller last saw it, as for a save.",
  }),
  openLayers: z.array(z.uuid().toLowerCase()).max(MAX_MAP_LAYERS).optional().meta({
    description:
      "The private layers that the caller agrees to open to others, as `layers_would_open` named them. One that wouldn't open is ignored.",
  }),
});

/**
 * Earlier versions of a map (D-217, D-228), under /api. For whoever may edit the map, by
 * a session only. Mounted after the map routes, whose body limit covers these.
 */
export function mapVersionRoutes(
  maps: MapService,
  versions: MapVersionService | undefined,
  unreadable: UnreadableLayers,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const actorOf = (user: CurrentUser) => mapActor(user, unreadable);
  const service = () => {
    if (!versions) throw new ApiError(503, "unavailable", "Versions are not kept here.");
    return versions;
  };

  routes.get("/maps/:id/versions", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(
      await service().list(c.req.param("id"), actorOf(c.var.user), c.req.query("cursor")),
    );
  });

  routes.patch("/maps/:id/versions/:versionId", async (c) => {
    const body = RenameBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    const { id, versionId } = c.req.param();
    const version = await service().rename(id, versionId, body.data.name, actorOf(c.var.user));
    return c.json({ version });
  });

  routes.delete("/maps/:id/versions/:versionId", async (c) => {
    const { id, versionId } = c.req.param();
    const { createdAt } = await service().remove(id, versionId, actorOf(c.var.user));
    // Which one it was, by its time; nothing of what it held (D-228).
    c.set("audit", { details: { createdAt: createdAt.toISOString() } });
    return c.body(null, 204);
  });

  routes.post("/maps/:id/versions/:versionId/restore", async (c) => {
    const body = RestoreBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    const { id, versionId } = c.req.param();
    const user = c.var.user;
    const actor = actorOf(user);
    // Asked again with the map locked: this says it as the other routes do.
    await mapToWorkOn(maps, id, actor);
    const { map, leftOut } = await maps.restore(id, versionId, body.data, actor);
    return c.json({ map: forCaller(map, user), leftOut });
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const MapVersion = named(
  "MapVersion",
  "What a map was after a save (D-217).",
  z.strictObject({
    id: Uuid.meta({ description: "Also opens its preview, as a draft's id does." }),
    name: z.string().nullable(),
    createdAt: Timestamp,
    by: Person.nullable().meta({
      description:
        "Who saved it; null for a change outside the editor, such as a renamed field or a deleted layer, or once that person is deleted.",
    }),
    current: z.boolean().meta({
      description: "The newest version, while the map is still as it says.",
    }),
  }),
);

const mapNotFound: ErrorDoc = {
  status: 404,
  code: "map_not_found",
  when: "No such map, or one the caller cannot read.",
};
const versionNotFound: ErrorDoc = {
  status: 404,
  code: "version_not_found",
  when: "The map has no such version; it may be another map's, or deleted, by age or by hand.",
};
const notEditable: ErrorDoc = {
  status: 403,
  code: "map_not_editable",
  when: "The caller reads the map but may not change it.",
};
const invalidBody: ErrorDoc = { status: 400, code: "invalid_body", when: "The body is not valid." };

export const mapVersionDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/maps/:id/versions",
    params: { id: "The map's id." },
    operationId: "listMapVersions",
    tag: "Maps",
    summary: "List a map's earlier versions",
    description:
      "What the map was after each save (D-217), 50 at a time, newest first. For whoever may edit the map; not for API keys. A change made outside the editor is kept with the next save. Versions without a name go after 30 days, but for the map's newest 50, and there are at most 500 of them.",
    auth: "user",
    stability: "internal",
    query: z.object({
      cursor: z.string().optional().meta({ description: "`next` of the page before." }),
    }),
    responses: {
      200: {
        description: "The versions.",
        schema: z.strictObject({
          versions: z.array(MapVersion),
          next: z.string().nullable().meta({ description: "Null on the last page." }),
        }),
      },
    },
    errors: [
      { status: 400, code: "invalid_cursor", when: "`cursor` is not one of this list." },
      mapNotFound,
      notEditable,
    ],
  },
  {
    method: "patch",
    path: "/maps/:id/versions/:versionId",
    params: { id: "The map's id.", versionId: "The version's id." },
    operationId: "renameMapVersion",
    tag: "Maps",
    summary: "Name a version of a map",
    description: "A version with a name is kept until the map is deleted (D-217).",
    auth: "user",
    stability: "internal",
    body: RenameBody,
    responses: {
      200: { description: "The version.", schema: z.strictObject({ version: MapVersion }) },
    },
    errors: [invalidBody, mapNotFound, versionNotFound, notEditable],
  },
  {
    method: "delete",
    path: "/maps/:id/versions/:versionId",
    params: { id: "The map's id.", versionId: "The version's id." },
    operationId: "deleteMapVersion",
    tag: "Maps",
    summary: "Delete a version of a map",
    description:
      "Takes one earlier version away for good, with or without a name (D-228): for a text or a picture that was saved by mistake. For whoever may edit the map; not for API keys. The map itself stays as it is, so the version that is `current` can't be deleted: change the map and save it first. A picture that only this version named can be read for about a day more by those who may edit the map and know its name, and is then deleted; one that the map, a draft or another version names stays.",
    auth: "user",
    stability: "internal",
    responses: { 204: { description: "Deleted." } },
    errors: [
      notEditable,
      mapNotFound,
      versionNotFound,
      {
        status: 409,
        code: "version_current",
        when: "The version is the map as it is now.",
      },
    ],
  },
  {
    method: "post",
    path: "/maps/:id/versions/:versionId/restore",
    params: { id: "The map's id.", versionId: "The version's id." },
    operationId: "restoreMapVersion",
    tag: "Maps",
    summary: "Save a map as an earlier version has it",
    description: [
      "A save like `PUT /maps/{id}`, with the content of the version (D-217): it bumps the revision and becomes the newest version. The slug, visibility, listing, owner, shares and map keys stay as they are, and the thumbnail is taken away until the next one is sent.",
      "",
      "It opens nothing that a save couldn't. On a public map, or one with a map key, a layer comes back only if it is public, open there already, or one that both the caller and the map's owner may make public. On any other map, if it is on the map now or both may read it. Shares grant no more than before.",
      "",
      "If a private layer would then be read by others who don't read it through the map now, being public or having a map key, nothing changes and the answer is 409 `layers_would_open` with those `layers`. Send their ids in `openLayers` to go ahead. Every layer that would open must be in it, so one that came up since is asked about again.",
      "",
      "What is gone is replaced: a style by the layer's default one, the basemap by the instance's. A filter that no longer fits stays, and the map shows nothing of its layer (`filterProblem`).",
    ].join("\n"),
    auth: "user",
    stability: "internal",
    body: RestoreBody,
    responses: {
      200: {
        description: "The map as it is now, and what of the version didn't come back.",
        schema: z.strictObject({
          map: MapSchema,
          leftOut: z.strictObject({
            layers: z.number().int().meta({
              description: "Layers that are deleted or that the map may not have; not which.",
            }),
            styles: z.number().int().meta({
              description:
                "Layers that have their default style, as theirs is gone or doesn't fit.",
            }),
            basemap: z.boolean().meta({ description: "The basemap is gone." }),
          }),
        }),
      },
    },
    errors: [
      invalidBody,
      notEditable,
      {
        status: 403,
        code: "admin_required",
        when: "The right to change the map went away at that moment.",
      },
      {
        status: 403,
        code: "make_public_required",
        when: "The map is public, and its owner may no longer make public a layer it opens (D-170).",
      },
      {
        status: 403,
        code: "row_rule_admin_only",
        when: "The map is public, and a team has a row rule on a layer it opens (D-170).",
      },
      mapNotFound,
      versionNotFound,
      {
        status: 409,
        code: "map_changed",
        when: "Someone saved the map since `revision`; reload it.",
      },
      {
        status: 409,
        code: "layers_would_open",
        when: "Others would read the private `layers` (`id`, `title`) through the map, which don't now, and `openLayers` doesn't name them all.",
      },
      {
        status: 422,
        code: "version_unreadable",
        when: "The version's design is of a form that this Karta can't read. Nothing was changed.",
      },
    ],
  },
];
