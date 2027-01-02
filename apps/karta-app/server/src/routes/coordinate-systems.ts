import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import type { FindCoordinateSystems } from "../data/crs.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import { parseListQuery } from "./list-query.js";

const Query = z.strictObject({
  q: z.string().trim().max(100).optional().meta({
    description:
      "Words that must all be in the system's name or code, ignoring case, such as `utm 48s`, `epsg:32748` or `32748`. Without it: WGS 84 and Web Mercator.",
  }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .meta({ description: "Systems to answer, 1 to 50; 20 by default." }),
});

/** `GET /api/coordinate-systems` (D-281): to choose the system of a file. */
export function coordinateSystemRoutes(find: FindCoordinateSystems | undefined): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.get("/coordinate-systems", async (c) => {
    const parsed = parseListQuery(c, Query);
    if ("response" in parsed) return parsed.response;
    if (!find) {
      throw new ApiError(
        503,
        "coordinate_systems_unavailable",
        "This replica can't look up coordinate systems.",
      );
    }
    return c.json({ systems: await find(parsed.data.q ?? "", parsed.data.limit) });
  });
  return routes;
}

export const coordinateSystemDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/coordinate-systems",
    operationId: "searchCoordinateSystems",
    tag: "Uploads",
    summary: "Search coordinate systems",
    description:
      "The coordinate systems that PostGIS knows, to choose the one of a file (D-281). A system whose number is asked for comes first, then those of EPSG, those not deprecated, and short names.",
    auth: "user",
    stability: "internal",
    query: Query,
    responses: {
      200: {
        description: "The systems that match best.",
        schema: z.strictObject({
          systems: z.array(
            z.strictObject({
              srid: z.number().int().meta({ description: "The number for `sourceSrid`." }),
              code: z.string().meta({ description: "Such as `EPSG:32748`." }),
              name: z.string(),
            }),
          ),
        }),
      },
    },
    errors: [
      {
        status: 503,
        code: "coordinate_systems_unavailable",
        when: "This replica can't look up coordinate systems.",
      },
    ],
  },
];
