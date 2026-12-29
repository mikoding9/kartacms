import { DESIGN_LIMITS } from "@karta/job-types/map-design";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import { MAX_MAP_IMAGE_BYTES, type MapImageService, mapImageTooLarge } from "../maps/images.js";
import { mapActor, type UnreadableLayers } from "../maps/readable.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { imageAnswer, imageResponse } from "./thumbnails.js";

/**
 * Pictures on a map's page (D-203), under /api: for the editor and the preview.
 * Visitors get those of the saved design from /pub. Mounted before the map
 * routes, so their 1 MB body limit comes second.
 */
export function mapImageRoutes(
  images: MapImageService | undefined,
  unreadable: UnreadableLayers,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const service = () => {
    if (!images) throw new ApiError(503, "unavailable", "Pictures are not stored here.");
    return images;
  };

  routes.post(
    "/maps/:id/images",
    bodyLimit({
      maxSize: MAX_MAP_IMAGE_BYTES,
      onError: (c) => {
        const e = mapImageTooLarge();
        return c.json(errorJson(e.code, e.message), 413);
      },
    }),
    async (c) => {
      const image = await service().add(
        c.req.param("id"),
        c.req.header("content-type"),
        new Uint8Array(await c.req.arrayBuffer()),
        mapActor(c.var.user, unreadable),
      );
      return c.json({ image }, 201);
    },
  );

  routes.get("/maps/:id/images/:name", async (c) =>
    imageResponse(
      await service().ofMap(
        c.req.param("id"),
        c.req.param("name"),
        mapActor(c.var.user, unreadable),
      ),
    ),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const noMap: ErrorDoc = {
  status: 404,
  code: "map_not_found",
  when: "No such map, or one the caller can't read.",
};

export const mapImageDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/maps/:id/images",
    operationId: "addMapImage",
    tag: "Maps",
    summary: "Send a picture for a map's page",
    description: `A picture for the map's \`design\` (D-203), at most 2 MB. It counts in the caller's storage. A design can name ${DESIGN_LIMITS.pictures}; one that no design and no draft names is deleted after a day.`,
    auth: "user",
    stability: "stable",
    params: { id: "The map's id." },
    rawBody: {
      contentType: "image/webp",
      description:
        "The image itself: PNG, JPEG or WebP, with the matching `Content-Type` (`image/png`, `image/jpeg` or `image/webp`).",
    },
    responses: {
      201: {
        description: "Stored.",
        schema: z.strictObject({
          image: z.string().meta({ description: "Its name, for a picture block's `image`." }),
        }),
      },
    },
    errors: [
      {
        status: 400,
        code: "invalid_image",
        when: "The body is not a PNG, JPEG or WebP image, or not what its Content-Type says.",
      },
      { status: 403, code: "map_not_editable", when: "The caller may not change the map." },
      noMap,
      {
        status: 409,
        code: "too_many_images",
        when: "Too many pictures were sent to the map; unused ones go after a day.",
      },
      {
        status: 409,
        code: "storage_limit",
        when: "The caller has no room left for it (D-196).",
      },
      {
        status: 409,
        code: "installation_storage_limit",
        when: "The whole installation has no room left for it (D-263).",
      },
      { status: 413, code: "file_too_large", when: "The picture is larger than 2 MB." },
    ],
  },
  {
    method: "get",
    path: "/maps/:id/images/:name",
    operationId: "getMapImage",
    tag: "Maps",
    summary: "A picture on a map's page",
    description:
      "A picture that the map's design names, for whoever may read the map; to whoever may edit it, also one that isn't saved yet. Visitors get those of the saved design from `/pub/maps/{slug}/images/{name}`.",
    auth: "user",
    stability: "stable",
    params: { id: "The map's id.", name: "The picture's name." },
    responses: imageAnswer,
    errors: [noMap, { status: 404, code: "image_not_found", when: "The map has no such picture." }],
  },
];
