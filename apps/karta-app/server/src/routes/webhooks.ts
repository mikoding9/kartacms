import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { WEBHOOK_EVENTS } from "../db/schema.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import type { WebhookService } from "../webhooks/service.js";

const name = z.string().trim().min(1).max(100);
const url = z
  .url({ protocol: /^https?$/ })
  .max(2000)
  .meta({
    description:
      "An http or https address, without a user name or password. A private address only if the operator allows it (`KARTA_PROXY_ALLOW_PRIVATE`).",
  });
const events = z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(100);
const layerIds = z.array(Uuid).min(1).max(500).nullable().meta({
  description:
    "Only these layers' events, and failed jobs of these layers; null for all. Map events come for every map.",
});

export const CreateWebhookBody = z.strictObject({
  name,
  url,
  events,
  layerIds: layerIds.optional(),
});

export const UpdateWebhookBody = z
  .strictObject({
    name: name.optional(),
    url: url.optional(),
    events: events.optional(),
    layerIds: layerIds.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), "Nothing to change.");

const DeliveriesQuery = z.strictObject({
  cursor: z.string().min(1).max(500).optional().meta({
    description: "`next` of the page before.",
  }),
});

/** Webhooks (D-177), under /api: for admins only, by auth/requirements.ts. */
export function webhookRoutes(webhooks: WebhookService | undefined): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  const service = () => {
    if (!webhooks) {
      throw new ApiError(503, "webhooks_unavailable", "Webhooks are not available here.");
    }
    return webhooks;
  };
  async function body<T>(c: Context<AuthEnv>, schema: z.ZodType<T>): Promise<T> {
    const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
    }
    return parsed.data;
  }

  routes.get("/webhooks", async (c) =>
    c.json({ webhooks: await service().list(), canAdd: service().canAdd }),
  );

  routes.post("/webhooks", async (c) =>
    c.json(await service().create(await body(c, CreateWebhookBody), c.var.user.id), 201),
  );

  routes.patch("/webhooks/:id", async (c) => {
    const changes = await body(c, UpdateWebhookBody);
    const webhook = await service().update(c.req.param("id"), changes);
    // Which fields, never the address (D-145).
    c.set("audit", { details: { changed: Object.keys(changes) } });
    return c.json({ webhook });
  });

  routes.delete("/webhooks/:id", async (c) => {
    await service().remove(c.req.param("id"));
    return c.body(null, 204);
  });

  routes.post("/webhooks/:id/rotate-secret", async (c) =>
    c.json(await service().rotateSecret(c.req.param("id"))),
  );

  routes.post("/webhooks/:id/test", async (c) =>
    c.json({ delivery: await service().test(c.req.param("id")) }),
  );

  routes.get("/webhooks/:id/deliveries", async (c) => {
    const parsed = DeliveriesQuery.safeParse(c.req.query());
    if (!parsed.success) {
      throw new ApiError(400, "invalid_query", z.prettifyError(parsed.error));
    }
    return c.json(await service().deliveries(c.req.param("id"), parsed.data.cursor));
  });

  routes.post("/webhooks/:id/deliveries/:deliveryId/resend", async (c) =>
    c.json({ delivery: await service().resend(c.req.param("id"), c.req.param("deliveryId")) }, 202),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const DeliveryStatus = z.enum(["pending", "delivered", "failed"]);

const WebhookSchema = named(
  "Webhook",
  "An address that is told what changed (D-177). The secret is never in it.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    url: z.string(),
    events: z.array(z.enum(WEBHOOK_EVENTS)),
    layerIds: z.array(Uuid).nullable().meta({
      description: "The chosen layers, which may be gone since; null: every layer.",
    }),
    enabled: z.boolean(),
    stopped: z.boolean().meta({
      description:
        "Karta turned it off itself: it failed for 5 days, or its receiver answered 410.",
    }),
    stoppedAt: Timestamp.nullable(),
    failingSince: Timestamp.nullable().meta({
      description: "Since when nothing has been delivered; null after a delivery that worked.",
    }),
    lastDelivery: z.strictObject({ status: DeliveryStatus, at: Timestamp }).nullable(),
    createdAt: Timestamp,
    createdBy: Person.nullable().meta({
      description: "Who set it up; null when that person was deleted since.",
    }),
    createdByActiveAdmin: z.boolean().meta({
      description:
        "Whether that person is an active admin now. When false, they lost the role, were disabled or were deleted, and the webhook goes on all the same (D-224).",
    }),
  }),
);

const DeliverySchema = named(
  "WebhookDelivery",
  "One message to one webhook. Kept for 30 days.",
  z.strictObject({
    id: Uuid.meta({ description: "Also the message's `webhook-id`, the same at every attempt." }),
    event: z.enum([...WEBHOOK_EVENTS, "test"]),
    subjectId: Uuid.nullable().meta({ description: "The layer, map or job; null for a test." }),
    title: z.string().nullable().meta({
      description: "The layer's or map's title then; for a job its layer's title, or its type.",
    }),
    status: DeliveryStatus,
    attempts: z.int(),
    responseStatus: z.int().nullable().meta({ description: "Of the last attempt." }),
    error: z.string().nullable().meta({ description: "Why the last attempt failed." }),
    createdAt: Timestamp,
    lastAttemptAt: Timestamp.nullable(),
    nextAttemptAt: Timestamp.nullable().meta({ description: "Null once delivered or failed." }),
  }),
);

const WithSecret = z.strictObject({
  webhook: WebhookSchema,
  secret: z.string().meta({
    description: "The signing secret, `whsec_…`. Shown only in this answer: store it now.",
  }),
});

const id = { id: "The webhook's id." };
const missing: ErrorDoc = { status: 404, code: "webhook_not_found", when: "No such webhook." };
const noKey: ErrorDoc = {
  status: 409,
  code: "secrets_key_missing",
  when: "The server has no `KARTA_SECRETS_KEY` to encrypt the secret with.",
};
const badTarget: ErrorDoc[] = [
  {
    status: 422,
    code: "url_not_allowed",
    when: "The address is private, or has a user name or password.",
  },
  { status: 422, code: "layer_not_found", when: "One of `layerIds` is no layer." },
];

export const webhookDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/webhooks",
    operationId: "listWebhooks",
    tag: "Webhooks",
    summary: "List webhooks",
    auth: "admin",
    stability: "stable",
    responses: {
      200: {
        description: "All of them, by name.",
        schema: z.object({
          webhooks: z.array(WebhookSchema),
          canAdd: z.boolean().meta({
            description:
              "False when the server has no `KARTA_SECRETS_KEY`: a webhook can't be added then.",
          }),
        }),
      },
    },
  },
  {
    method: "post",
    path: "/webhooks",
    operationId: "createWebhook",
    tag: "Webhooks",
    summary: "Add a webhook",
    description:
      "Karta then sends a signed POST to the address for each event (D-177), as the Standard Webhooks specification says. The message has the event, the time, and the id, slug, title and visibility of the thing. Data changes of a layer within a minute are one message. At most 50 webhooks.",
    auth: "admin",
    stability: "stable",
    body: CreateWebhookBody,
    bodyExamples: {
      "Every data change": {
        name: "Rebuild the site",
        url: "https://hooks.example.org/karta",
        events: ["layer.data_changed", "layer.deleted"],
      },
    },
    responses: {
      201: { description: "The webhook, and its secret (shown once).", schema: WithSecret },
    },
    errors: [
      ...badTarget,
      noKey,
      { status: 409, code: "too_many_webhooks", when: "There are 50 already." },
    ],
  },
  {
    method: "patch",
    path: "/webhooks/:id",
    operationId: "updateWebhook",
    tag: "Webhooks",
    summary: "Change a webhook, or turn it on or off",
    description:
      "`enabled: true` also clears a stop. While it is off nothing is recorded for it, and what was waiting is marked failed.",
    auth: "admin",
    stability: "stable",
    params: id,
    body: UpdateWebhookBody,
    responses: {
      200: { description: "The webhook.", schema: z.object({ webhook: WebhookSchema }) },
    },
    errors: [missing, ...badTarget],
  },
  {
    method: "delete",
    path: "/webhooks/:id",
    operationId: "deleteWebhook",
    tag: "Webhooks",
    summary: "Delete a webhook and its deliveries",
    auth: "admin",
    stability: "stable",
    params: id,
    responses: { 204: { description: "Deleted." } },
    errors: [missing],
  },
  {
    method: "post",
    path: "/webhooks/:id/rotate-secret",
    operationId: "rotateWebhookSecret",
    tag: "Webhooks",
    summary: "Make a new signing secret",
    description:
      "The old one stops at once: messages sent from now on are signed with the new one.",
    auth: "admin",
    stability: "stable",
    params: id,
    responses: {
      200: { description: "The webhook, and its new secret (shown once).", schema: WithSecret },
    },
    errors: [missing, noKey],
  },
  {
    method: "post",
    path: "/webhooks/:id/test",
    operationId: "testWebhook",
    tag: "Webhooks",
    summary: "Send a test",
    description:
      "Sends one message of type `test` now and waits up to 10 seconds for the answer: the outcome is in the delivery. It is not tried again. Works while the webhook is off.",
    auth: "admin",
    stability: "stable",
    params: id,
    responses: {
      200: {
        description: "The delivery, delivered or failed.",
        schema: z.object({ delivery: DeliverySchema }),
      },
    },
    errors: [missing],
  },
  {
    method: "get",
    path: "/webhooks/:id/deliveries",
    operationId: "listWebhookDeliveries",
    tag: "Webhooks",
    summary: "List a webhook's deliveries",
    description: "Newest first, 50 a page, of the last 30 days.",
    auth: "admin",
    stability: "stable",
    params: id,
    query: DeliveriesQuery,
    responses: {
      200: {
        description: "One page.",
        schema: z.object({
          deliveries: z.array(DeliverySchema),
          next: z
            .string()
            .nullable()
            .meta({ description: "The cursor of the next page; null on the last." }),
        }),
      },
    },
    errors: [
      { status: 400, code: "invalid_cursor", when: "`cursor` is not one of this list." },
      missing,
    ],
  },
  {
    method: "post",
    path: "/webhooks/:id/deliveries/:deliveryId/resend",
    operationId: "resendWebhookDelivery",
    tag: "Webhooks",
    summary: "Send a message again",
    description:
      "The same message with the same `webhook-id`, within seconds. If it fails, what is left of its retries follows.",
    auth: "admin",
    stability: "stable",
    params: { ...id, deliveryId: "The delivery's id." },
    responses: {
      202: {
        description: "The delivery, pending.",
        schema: z.object({ delivery: DeliverySchema }),
      },
    },
    errors: [
      missing,
      { status: 404, code: "delivery_not_found", when: "This webhook has no such delivery." },
      { status: 409, code: "webhook_off", when: "The webhook is off." },
      { status: 409, code: "delivery_pending", when: "It is about to be sent, or being sent." },
    ],
  },
];
