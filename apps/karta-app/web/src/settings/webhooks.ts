/** What the webhook screens share (D-177): addresses, the events in words, states and messages. */
import { ApiError } from "../api/client.ts";
import type {
  DeliveryStatus,
  Webhook,
  WebhookDelivery,
  WebhookEvent,
  WebhookInput,
} from "../api/types.ts";
import { addressProblem } from "../layers/schedule.ts";

export const WEBHOOKS_KEY = "/api/webhooks";
export const webhookPath = (id: string) => `${WEBHOOKS_KEY}/${encodeURIComponent(id)}`;

/** GET /api/webhooks/:id/deliveries, a page at a time; `cursor` is the page before's `nextCursor`. */
export const deliveriesUrl = (id: string, cursor?: string) =>
  `${webhookPath(id)}/deliveries${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`;

export interface DeliveriesPage {
  deliveries: WebhookDelivery[];
  nextCursor: string | null;
}

export const EVENT_GROUPS: {
  legend: string;
  events: { value: WebhookEvent; label: string; description?: string }[];
}[] = [
  {
    legend: "Layers",
    events: [
      { value: "layer.created", label: "Layer added" },
      {
        value: "layer.updated",
        label: "Layer settings changed",
        description: "Its title, fields, styles, mode or visibility.",
      },
      {
        value: "layer.data_changed",
        label: "Layer data changed",
        description: "New data, a refresh, or edited features. At most one message a minute.",
      },
      { value: "layer.deleted", label: "Layer deleted" },
    ],
  },
  {
    legend: "Maps",
    events: [
      { value: "map.created", label: "Map added" },
      { value: "map.updated", label: "Map changed" },
      { value: "map.deleted", label: "Map deleted" },
    ],
  },
  { legend: "Jobs", events: [{ value: "job.failed", label: "Job failed" }] },
];

const ALL_EVENTS = EVENT_GROUPS.flatMap((group) => group.events);

export const eventLabel = (event: WebhookDelivery["event"]): string =>
  event === "test" ? "Test" : (ALL_EVENTS.find((item) => item.value === event)?.label ?? event);

/** "Layer added, Map changed", or "3 events" when naming them would be long. */
export function eventsText(events: WebhookEvent[]): string {
  if (events.length === ALL_EVENTS.length) return "All events";
  return events.length <= 2 ? events.map(eventLabel).join(", ") : `${events.length} events`;
}

export const layersText = (layerIds: string[] | null): string =>
  layerIds === null ? "All layers" : `${layerIds.length} layer${layerIds.length === 1 ? "" : "s"}`;

/** The host only: with many services, whoever knows the whole address can post to it. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "—";
  }
}

type Tone = "gray" | "green" | "amber" | "red" | "blue";

export function webhookState(webhook: Webhook): { value: string; label: string; tone: Tone } {
  if (webhook.stopped) return { value: "stopped", label: "Stopped", tone: "red" };
  if (!webhook.enabled) return { value: "off", label: "Off", tone: "gray" };
  if (webhook.failingSince) return { value: "failing", label: "Failing", tone: "amber" };
  return { value: "on", label: "On", tone: "green" };
}

export const DELIVERY_STATUS: Record<DeliveryStatus, { label: string; tone: Tone }> = {
  pending: { label: "Waiting", tone: "blue" },
  delivered: { label: "Delivered", tone: "green" },
  failed: { label: "Failed", tone: "red" },
};

/** Where the thing a delivery tells of is, unless it is gone. */
export function subjectHref({
  event,
  subjectId,
}: Pick<WebhookDelivery, "event" | "subjectId">): string | null {
  if (!subjectId || event === "test" || event.endsWith(".deleted")) return null;
  const id = encodeURIComponent(subjectId);
  if (event.startsWith("layer.")) return `/layers/${id}`;
  return event.startsWith("map.") ? `/maps/${id}` : `/jobs/${id}`;
}

export const webhookMessage = (error: unknown): string =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

// ---------------------------------------------------------------------------
// The form

export const MAX_NAME = 100;

export interface WebhookForm {
  name: string;
  url: string;
  events: WebhookEvent[];
  /** Whether only the layers in `layerIds` count. */
  chosen: boolean;
  layerIds: string[];
}

export type WebhookErrors = Partial<Record<"name" | "url" | "events" | "layerIds", string>>;

export const formForWebhook = (webhook: Webhook | null): WebhookForm => ({
  name: webhook?.name ?? "",
  url: webhook?.url ?? "",
  events: webhook?.events ?? [],
  chosen: (webhook?.layerIds ?? null) !== null,
  layerIds: webhook?.layerIds ?? [],
});

/** Whether an event is one that chosen layers limit: those of layers, and of jobs on them. */
export const hasLayerEvents = (events: WebhookEvent[]) =>
  events.some((event) => !event.startsWith("map."));

/**
 * The form as the API takes it, or what is wrong with it. `known` are the ids of
 * the layers there are: a chosen layer that was deleted meanwhile is left out.
 */
export function webhookInput(
  form: WebhookForm,
  known: ReadonlySet<string> | null,
): { ok: true; input: WebhookInput } | { ok: false; errors: WebhookErrors } {
  const errors: WebhookErrors = {};
  const name = form.name.trim();
  if (!name) errors.name = "Enter a name.";
  else if (name.length > MAX_NAME) errors.name = `At most ${MAX_NAME} characters.`;
  const url = addressProblem(form.url);
  if (url) errors.url = url;
  if (form.events.length === 0) errors.events = "Choose at least one event.";
  const chosen = form.chosen && hasLayerEvents(form.events);
  const layerIds = known ? form.layerIds.filter((id) => known.has(id)) : form.layerIds;
  if (chosen && layerIds.length === 0) errors.layerIds = "Choose at least one layer.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    input: {
      name,
      url: form.url.trim(),
      // In the list's order, however they were ticked.
      events: ALL_EVENTS.map((item) => item.value).filter((event) => form.events.includes(event)),
      layerIds: chosen ? layerIds : null,
    },
  };
}
