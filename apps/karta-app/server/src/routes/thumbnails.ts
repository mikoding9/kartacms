import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import {
  imageTooLarge,
  MAX_THUMBNAIL_BYTES,
  type StoredThumbnail,
  type ThumbnailService,
} from "../catalogue/thumbnails.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import { mapActor, type UnreadableLayers } from "../maps/readable.js";
import type { MapActor } from "../maps/service.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";

/**
 * Thumbnails of maps, layers and basemaps (D-123, D-198), under /api: the body is the
 * image itself. A layer's is for whoever manages it (D-169); a map's, whoever may edit the
 * map. Mounted before the map routes, so their 1 MB body limit comes second.
 */
export function thumbnailRoutes(
  thumbnails: ThumbnailService | undefined,
  unreadable: UnreadableLayers = async (_, ids) => [...ids],
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const limit = bodyLimit({
    maxSize: MAX_THUMBNAIL_BYTES,
    onError: (c) => {
      const e = imageTooLarge();
      return c.json(errorJson(e.code, e.message), 413);
    },
  });

  const service = (): ThumbnailService => {
    if (!thumbnails) throw new ApiError(503, "unavailable", "Thumbnails are not stored here.");
    return thumbnails;
  };
  /** As the map routes: an admin, or someone under the owner rules (D-085). */
  const actorOf = (user: CurrentUser): MapActor => mapActor(user, unreadable);

  routes.put("/layers/:id/thumbnail", limit, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const url = await service().forLayer(
      c.req.param("id"),
      c.req.header("content-type"),
      bytes,
      c.var.user,
    );
    return c.json({ thumbnailUrl: url });
  });

  routes.put("/maps/:id/thumbnail", limit, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const { url, chosen, kept } = await service().forMap(
      c.req.param("id"),
      c.req.header("content-type"),
      bytes,
      actorOf(c.var.user),
      {
        automatic: c.req.query("automatic") === "true",
        replace: c.req.query("replace") === "true",
      },
    );
    // Who sent it decides whether they see it later (`mapPictureHiddenSql`): never
    // said of a picture that was kept, which someone else may have sent.
    c.set("audit", {
      details: kept ? { kept: true } : { thumbnail: url.slice(url.lastIndexOf("/") + 1) },
    });
    return c.json({ thumbnailUrl: url, chosen });
  });

  routes.delete("/maps/:id/thumbnail", async (c) => {
    await service().removeFromMap(c.req.param("id"), actorOf(c.var.user));
    c.set("audit", { details: { removed: true } });
    return c.body(null, 204);
  });

  routes.get("/maps/:id/thumbnail", async (c) => {
    const id = c.req.param("id");
    const image = await service().ofMap(id, actorOf(c.var.user));
    if (!image) {
      return c.json(errorJson("thumbnail_not_found", `Map ${id} has no thumbnail.`), 404);
    }
    return imageResponse(image);
  });

  // Admins only (the /api guards), as every change of a basemap.
  routes.put("/basemaps/:id/thumbnail", limit, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const url = await service().forBasemap(c.req.param("id"), c.req.header("content-type"), bytes);
    return c.json({ thumbnailUrl: url });
  });

  routes.get("/basemaps/:id/thumbnail", async (c) => {
    const id = c.req.param("id");
    const image = await service().ofBasemap(id);
    if (!image) {
      return c.json(errorJson("thumbnail_not_found", `Basemap ${id} has no thumbnail.`), 404);
    }
    return imageResponse(image);
  });

  return routes;
}

/** A picture for the admin panel. */
export function imageResponse(
  image: Pick<StoredThumbnail, "body" | "type"> & { length?: number | undefined },
): Response {
  const headers: Record<string, string> = {
    "Content-Type": image.type,
    // The URL names the picture (`?v=`); private, since the map may be.
    "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  };
  if (image.length !== undefined) headers["Content-Length"] = String(image.length);
  return new Response(image.body, { status: 200, headers });
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const ThumbnailAnswer = z.strictObject({
  thumbnailUrl: z.string().meta({
    description:
      "`/pub/thumbnails/<new id>`, relative to the app's URL. It answers only while the item is public.",
  }),
});

const rawBody = {
  contentType: "image/webp",
  description:
    "The image itself, at most 512 KiB: PNG, JPEG or WebP, with the matching `Content-Type` (`image/png`, `image/jpeg` or `image/webp`).",
};

const imageErrors: ErrorDoc[] = [
  {
    status: 400,
    code: "invalid_image",
    when: "`Content-Type` is not PNG, JPEG or WebP, or the body's first bytes are not an image of that type.",
  },
  { status: 413, code: "file_too_large", when: "The image is over 512 KiB." },
];

const stored =
  "Stores the image under a new id, never reused, and points the item at it; the previous picture is deleted. No revision is bumped (D-123).";

export const imageAnswer: RouteDoc["responses"] = {
  200: {
    description: "The image.",
    contentType: "image/webp",
    headers: {
      "Content-Type": "`image/png`, `image/jpeg` or `image/webp`.",
      "Cache-Control": "`private, max-age=86400`.",
    },
  },
};

export const fontAnswer: RouteDoc["responses"] = {
  200: {
    description: "The font.",
    contentType: "font/ttf",
    headers: {
      "Content-Type": "`font/ttf` or `font/otf`.",
      "Cache-Control": "`private, max-age=86400`.",
    },
  },
};

const noBasemap: ErrorDoc = {
  status: 404,
  code: "basemap_not_found",
  when: "No such basemap.",
};

const MapThumbnailQuery = z.object({
  automatic: z.enum(["true", "false"]).optional().meta({
    description:
      "`true`: a picture that nobody chose, as the editor takes of the map at each save (D-230). It is not stored while the map has a chosen one: the answer then names that one. Absent or `false`: the picture is the caller's choice.",
  }),
  replace: z.enum(["true", "false"]).optional().meta({
    description:
      'With `automatic=true`: the picture takes the place of a chosen one, which is deleted, and `thumbnailChosen` is false again. What "Back to the automatic picture" sends, so that the map is never without a picture.',
  }),
});

const MapThumbnailAnswer = ThumbnailAnswer.extend({
  chosen: z.boolean().meta({
    description:
      "Whether the map's picture is one that someone chose (D-230). True after `automatic=true` too when a chosen picture was kept: `thumbnailUrl` is then that picture's.",
  }),
});

const notEditable: ErrorDoc[] = [
  {
    status: 403,
    code: "admin_required",
    when: "A non-admin and a map that is public, not their own, or has an active map key (D-113).",
  },
  {
    status: 404,
    code: "map_not_found",
    when: "No such map, or a private map of another user (non-admins).",
  },
];

export const thumbnailDocs: RouteDoc[] = [
  {
    method: "put",
    path: "/basemaps/:id/thumbnail",
    operationId: "setBasemapThumbnail",
    tag: "Basemaps",
    summary: "Set a basemap's thumbnail",
    description: `The picture the admin panel shows for the basemap, captured from the form's preview in the browser. ${stored}`,
    auth: "admin",
    stability: "internal",
    params: { id: "The basemap's id." },
    rawBody,
    responses: {
      200: {
        description: "Stored.",
        schema: z.strictObject({
          thumbnailUrl: z
            .string()
            .meta({ description: "`/api/basemaps/<id>/thumbnail?v=<new id>`." }),
        }),
      },
    },
    errors: [...imageErrors, noBasemap],
  },
  {
    method: "get",
    path: "/basemaps/:id/thumbnail",
    operationId: "getBasemapThumbnail",
    tag: "Basemaps",
    summary: "A basemap's thumbnail",
    description:
      "The picture shown for the basemap in the admin panel. The basemap's `thumbnailUrl` adds `?v=<thumbnail id>`, so a new picture gets a new URL.",
    auth: "user",
    stability: "internal",
    params: { id: "The basemap's id." },
    responses: imageAnswer,
    errors: [
      noBasemap,
      { status: 404, code: "thumbnail_not_found", when: "The basemap has no thumbnail." },
    ],
  },
  {
    method: "put",
    path: "/layers/:id/thumbnail",
    operationId: "setLayerThumbnail",
    tag: "Layers",
    summary: "Set a layer's thumbnail",
    description: `The picture the catalogue shows for the layer, captured from its preview in the browser. ${stored}`,
    auth: "manage",
    stability: "internal",
    params: { id: "The layer's id." },
    rawBody,
    responses: { 200: { description: "Stored.", schema: ThumbnailAnswer } },
    errors: [...imageErrors],
  },
  {
    method: "put",
    path: "/maps/:id/thumbnail",
    operationId: "setMapThumbnail",
    tag: "Maps",
    summary: "Set a map's thumbnail",
    description: `The picture the catalogue and link previews show for the map. Whoever may edit the map may set it, signed in with a session: an API key is refused (403 \`key_not_allowed\`, D-172), so a script signs in first. A picture sent without \`automatic=true\` counts as chosen (D-230): the map's \`thumbnailChosen\` is true, and the editor keeps it at each save, until another is set, \`DELETE\` takes it off or an earlier version is restored. The editor sends its own picture of the map at a save with \`automatic=true\`. ${stored}`,
    auth: "user",
    stability: "internal",
    params: { id: "The map's id." },
    query: MapThumbnailQuery,
    lenientQuery: true,
    rawBody,
    responses: { 200: { description: "Stored, or kept.", schema: MapThumbnailAnswer } },
    errors: [...imageErrors, ...notEditable],
  },
  {
    method: "delete",
    path: "/maps/:id/thumbnail",
    operationId: "deleteMapThumbnail",
    tag: "Maps",
    summary: "Take a map's thumbnail off",
    description:
      "Deletes the map's picture, chosen or not (D-230), and `thumbnailChosen` is false again: the editor takes its own at the next save. Until then the map has no picture; the editor's \"Back to the automatic picture\" sends its own with `replace=true` instead. Whoever may edit the map may do it, signed in with a session: an API key is refused (D-172). No revision is bumped. Nothing happens to a map without a picture.",
    auth: "user",
    stability: "internal",
    params: { id: "The map's id." },
    responses: { 204: { description: "Taken off." } },
    errors: [...notEditable],
  },
  {
    method: "get",
    path: "/maps/:id/thumbnail",
    operationId: "getMapThumbnail",
    tag: "Maps",
    summary: "A map's thumbnail",
    description:
      "The map's current picture for the admin panel, whatever its visibility, to whoever may read the map (D-152) and all of its layers: it may show rows that a row rule keeps from the caller (D-223). The map's `panelThumbnailUrl` adds `?v=<thumbnail id>`, so a new picture gets a new URL.",
    auth: "user",
    stability: "internal",
    params: { id: "The map's id." },
    responses: imageAnswer,
    errors: [
      {
        status: 404,
        code: "map_not_found",
        when: "No such map, or a private map of another user (non-admins).",
      },
      {
        status: 404,
        code: "thumbnail_not_found",
        when: "The map has no thumbnail yet, or it may show what the caller can't read.",
      },
    ],
  },
];
