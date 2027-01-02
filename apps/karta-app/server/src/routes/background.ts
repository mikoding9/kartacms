import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import type { BackgroundStatusService } from "../background/status.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { Timestamp } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";

/** `GET /api/background` (D-185), for admins. */
export function backgroundRoutes(background: BackgroundStatusService | undefined): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.get("/background", async (c) => {
    if (!background) {
      throw new ApiError(503, "background_unavailable", "This replica has no background status.");
    }
    return c.json(await background.get());
  });
  return routes;
}

export const backgroundDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/background",
    operationId: "getBackgroundStatus",
    tag: "Service",
    summary: "Get the state of the background work",
    description:
      "Whether the background work runs (D-185): schedules, webhooks and clean-up, on a replica that the job queue has as a worker. When it stands still, schedules don't start, and webhooks and clean-up may stand still too: check the replicas with the `background` role.",
    auth: "admin",
    stability: "stable",
    responses: {
      200: {
        description: "The state.",
        schema: z.strictObject({
          lastRoundAt: Timestamp.nullable().meta({
            description:
              "When a replica that does the background work was last there, to the minute; null before the first time.",
          }),
          stalled: z.boolean().meta({
            description:
              "None has been there for more than 5 minutes. Not in the first 2 minutes after a replica has started the work again.",
          }),
          workerSeenAt: Timestamp.nullable().meta({
            description:
              "When a `karta-worker` that takes jobs was last there, to the minute; null before the first time.",
          }),
          workerStalled: z.boolean().meta({
            description:
              "The background work runs, but there has been no `karta-worker` for more than 5 minutes: jobs such as uploads wait. Always false while `stalled` is true, as nobody looks then.",
          }),
        }),
      },
    },
    errors: [
      {
        status: 503,
        code: "background_unavailable",
        when: "This replica has no background status.",
      },
    ],
  },
];
