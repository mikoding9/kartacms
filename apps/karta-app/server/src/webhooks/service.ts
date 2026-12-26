/** Webhooks as admins set them up, and their deliveries (D-177). The sending is in sender.ts. */
import { asc, eq, inArray, sql } from "drizzle-orm";
import { can } from "../auth/roles.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { WEBHOOK_EVENTS, type WebhookEvent } from "../db/schema.js";
import { ApiError, notAChoice, notThere } from "../errors.js";
import type { SafePoster } from "../net/safe-post.js";
import { OutboundError } from "../net/types.js";
import { SECRETS_KEY_MISSING, type SecretBox } from "../secrets.js";
import type { WebhookSender } from "./sender.js";
import { newWebhookSecret } from "./sign.js";

export type DeliveryStatus = "pending" | "delivered" | "failed";

/** A webhook as the API returns it; never its secret. */
export interface WebhookJson {
  id: string;
  name: string;
  url: string;
  events: WebhookEvent[];
  layerIds: string[] | null;
  enabled: boolean;
  stopped: boolean;
  stoppedAt: string | null;
  failingSince: string | null;
  lastDelivery: { status: DeliveryStatus; at: string } | null;
  createdAt: string;
  /** Null: deleted since. */
  createdBy: { id: string; name: string } | null;
  /** False: the webhook goes on for someone who is no active admin any more (D-224). */
  createdByActiveAdmin: boolean;
}

export interface DeliveryJson {
  id: string;
  event: WebhookEvent | "test";
  subjectId: string | null;
  title: string | null;
  status: DeliveryStatus;
  attempts: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
}

export interface WebhookInput {
  name: string;
  url: string;
  events: WebhookEvent[];
  layerIds?: string[] | null | undefined;
}

export type WebhookChanges = { [K in keyof WebhookInput]?: WebhookInput[K] | undefined } & {
  enabled?: boolean | undefined;
};

export interface WebhookService {
  /** Whether a webhook can be added: its secret needs `KARTA_SECRETS_KEY`. */
  readonly canAdd: boolean;
  list(): Promise<WebhookJson[]>;
  create(input: WebhookInput, by: string): Promise<{ webhook: WebhookJson; secret: string }>;
  update(id: string, changes: WebhookChanges): Promise<WebhookJson>;
  remove(id: string): Promise<void>;
  rotateSecret(id: string): Promise<{ webhook: WebhookJson; secret: string }>;
  /** Sends a test and waits for its one attempt. */
  test(id: string): Promise<DeliveryJson>;
  deliveries(
    id: string,
    cursor?: string,
  ): Promise<{ deliveries: DeliveryJson[]; next: string | null }>;
  resend(id: string, deliveryId: string): Promise<DeliveryJson>;
}

export interface WebhookServiceOptions {
  secrets: Pick<SecretBox, "canEncrypt" | "encrypt">;
  poster: Pick<SafePoster, "check">;
  sender: Pick<WebhookSender, "poke" | "test">;
}

/** Each one is looked at by every change to a layer or map, so there is an end to them. */
export const MAX_WEBHOOKS = 50;
export const DELIVERIES_PAGE = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** PostgreSQL's text of a timestamp in UTC, to the microsecond. */
const PG_TIME = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?\+00$/;

const notFound = (id: string) => notThere("webhook", id);

type Row = typeof schema.webhooks.$inferSelect;
type Creator = Pick<typeof schema.users.$inferSelect, "id" | "name" | "role" | "status">;
type Last = { status: DeliveryStatus; at: string | Date };

const toJson = (row: Row, last: Last | undefined, creator: Creator | undefined): WebhookJson => ({
  id: row.id,
  name: row.name,
  url: row.url,
  events: row.events,
  layerIds: row.layerIds,
  enabled: row.enabled,
  stopped: row.stoppedAt !== null,
  stoppedAt: row.stoppedAt?.toISOString() ?? null,
  failingSince: row.failingSince?.toISOString() ?? null,
  lastDelivery: last ? { status: last.status, at: new Date(last.at).toISOString() } : null,
  createdAt: row.createdAt.toISOString(),
  createdBy: creator ? { id: creator.id, name: creator.name } : null,
  createdByActiveAdmin: creator?.status === "active" && can(creator, "administer"),
});

function titleOf(payload: Record<string, unknown>): string | null {
  const data = (payload.data ?? {}) as {
    title?: string;
    layer?: { title?: string } | null;
    type?: string;
  };
  return data.title ?? data.layer?.title ?? data.type ?? null;
}

const toDelivery = (row: typeof schema.webhookDeliveries.$inferSelect): DeliveryJson => ({
  id: row.id,
  event: row.event,
  subjectId: row.subjectId,
  title: titleOf(row.payload),
  status: row.status,
  attempts: row.attempts,
  responseStatus: row.responseStatus,
  error: row.error,
  createdAt: row.createdAt.toISOString(),
  lastAttemptAt: row.lastAttemptAt?.toISOString() ?? null,
  nextAttemptAt: row.status === "pending" ? row.nextAttemptAt.toISOString() : null,
});

const encodeCursor = (at: string, id: string) =>
  Buffer.from(JSON.stringify([at, id])).toString("base64url");

function decodeCursor(text: string): { at: string; id: string } {
  try {
    const [at, id, ...rest] = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (PG_TIME.test(at) && !Number.isNaN(Date.parse(at)) && UUID.test(id) && rest.length === 0) {
      return { at, id };
    }
  } catch {
    // Not one of ours.
  }
  throw new ApiError(400, "invalid_cursor", "The cursor is not valid.");
}

const sorted = (events: readonly WebhookEvent[]) =>
  WEBHOOK_EVENTS.filter((event) => events.includes(event));

export function createWebhookService(db: Db, options: WebhookServiceOptions): WebhookService {
  const w = schema.webhooks;
  const d = schema.webhookDeliveries;

  async function lastOf(ids: string[]): Promise<Map<string, Last>> {
    if (ids.length === 0) return new Map();
    const { rows } = await db.execute<{ webhook_id: string } & Last>(sql`
      select l.webhook_id, l.status, coalesce(l.last_attempt_at, l.created_at) as at
      from ${w} w
      cross join lateral (
        select m.webhook_id, m.status, m.last_attempt_at, m.created_at from ${d} m
        where m.webhook_id = w.id order by m.created_at desc, m.id desc limit 1
      ) l
      where w.id = any(${sql.param(ids)}::uuid[])`);
    return new Map(rows.map((r) => [r.webhook_id, r]));
  }

  async function creatorsOf(rows: Row[]): Promise<Map<string | null, Creator>> {
    const ids = [...new Set(rows.flatMap((r) => r.createdBy ?? []))];
    if (ids.length === 0) return new Map();
    const { id, name, role, status } = schema.users;
    const people = await db
      .select({ id, name, role, status })
      .from(schema.users)
      .where(inArray(id, ids));
    return new Map(people.map((p) => [p.id, p]));
  }

  async function allJson(rows: Row[]): Promise<WebhookJson[]> {
    const last = await lastOf(rows.map((r) => r.id));
    const creators = await creatorsOf(rows);
    return rows.map((r) => toJson(r, last.get(r.id), creators.get(r.createdBy)));
  }

  const oneJson = async (row: Row) => (await allJson([row]))[0] as WebhookJson;

  async function get(id: string): Promise<Row> {
    const [row] = UUID.test(id) ? await db.select().from(w).where(eq(w.id, id)) : [];
    if (!row) throw notFound(id);
    return row;
  }

  /** Before the address is stored. Each request is checked again when it is made. */
  async function checkUrl(url: string): Promise<void> {
    try {
      await options.poster.check(url);
    } catch (e) {
      if (!(e instanceof OutboundError)) throw e;
      throw new ApiError(422, "url_not_allowed", `This address can't be used. ${e.message}`);
    }
  }

  async function checkLayers(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const rows = await db
      .select({ id: schema.layers.id })
      .from(schema.layers)
      .where(inArray(schema.layers.id, [...ids]));
    const there = new Set(rows.map((r) => r.id));
    const missing = ids.find((id) => !there.has(id));
    if (missing) throw notAChoice("layer", missing);
  }

  function sealed(): { secret: string; secretCiphertext: Buffer } {
    if (!options.secrets.canEncrypt) {
      throw new ApiError(409, "secrets_key_missing", SECRETS_KEY_MISSING);
    }
    const secret = newWebhookSecret();
    return { secret, secretCiphertext: options.secrets.encrypt(secret) };
  }

  const unique = (ids: string[] | null | undefined) =>
    ids ? [...new Set(ids.map((id) => id.toLowerCase()))] : null;

  return {
    canAdd: options.secrets.canEncrypt,

    async list() {
      const rows = await db
        .select()
        .from(w)
        .orderBy(asc(sql`lower(${w.name})`), asc(w.id));
      return allJson(rows);
    },

    async create(input, by) {
      const { secret, secretCiphertext } = sealed();
      const layerIds = unique(input.layerIds);
      await checkUrl(input.url);
      await checkLayers(layerIds ?? []);
      if ((await db.$count(w)) >= MAX_WEBHOOKS) {
        throw new ApiError(
          409,
          "too_many_webhooks",
          `There can be at most ${MAX_WEBHOOKS} webhooks. Delete one first.`,
        );
      }
      const [row] = await db
        .insert(w)
        .values({
          name: input.name,
          url: input.url,
          events: sorted(input.events),
          layerIds,
          secretCiphertext,
          createdBy: by,
        })
        .returning();
      if (!row) throw new Error("Inserting the webhook returned no row.");
      return { webhook: await oneJson(row), secret };
    },

    async update(id, changes) {
      const before = await get(id);
      const moved = changes.url !== undefined && changes.url !== before.url;
      if (moved) await checkUrl(changes.url as string);
      const layerIds = changes.layerIds === undefined ? undefined : unique(changes.layerIds);
      // A chosen layer that is gone since may stay chosen.
      const had = new Set(before.layerIds);
      await checkLayers((layerIds ?? []).filter((l) => !had.has(l)));
      const [row] = await db
        .update(w)
        .set({
          name: changes.name,
          url: changes.url,
          events: changes.events && sorted(changes.events),
          layerIds,
          enabled: changes.enabled,
          // On again, or somewhere else: its failures so far don't count.
          ...(changes.enabled ? { stoppedAt: null } : {}),
          ...((changes.enabled && !before.enabled) || moved ? { failingSince: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(w.id, id))
        .returning();
      if (!row) throw notFound(id);
      return oneJson(row);
    },

    async remove(id) {
      const gone = UUID.test(id)
        ? await db.delete(w).where(eq(w.id, id)).returning({ id: w.id })
        : [];
      if (gone.length === 0) throw notFound(id);
    },

    async rotateSecret(id) {
      await get(id);
      const { secret, secretCiphertext } = sealed();
      const [row] = await db.update(w).set({ secretCiphertext }).where(eq(w.id, id)).returning();
      if (!row) throw notFound(id);
      return { webhook: await oneJson(row), secret };
    },

    async test(id) {
      const deliveryId = UUID.test(id) ? await options.sender.test(id) : null;
      const [row] = deliveryId ? await db.select().from(d).where(eq(d.id, deliveryId)) : [];
      if (!row) throw notFound(id);
      return toDelivery(row);
    },

    async deliveries(id, cursor) {
      const after = cursor === undefined ? undefined : decodeCursor(cursor);
      await get(id);
      const rows = await db
        .select({ row: d, at: sql<string>`(${d.createdAt} at time zone 'UTC')::text || '+00'` })
        .from(d)
        .where(
          sql`${d.webhookId} = ${id}::uuid ${
            after
              ? sql`and (${d.createdAt}, ${d.id}) < (${after.at}::timestamptz, ${after.id}::uuid)`
              : sql``
          }`,
        )
        .orderBy(sql`${d.createdAt} desc, ${d.id} desc`)
        .limit(DELIVERIES_PAGE + 1);
      const page = rows.slice(0, DELIVERIES_PAGE);
      const last = page.at(-1);
      return {
        deliveries: page.map((r) => toDelivery(r.row)),
        next: rows.length > page.length && last ? encodeCursor(last.at, last.row.id) : null,
      };
    },

    async resend(id, deliveryId) {
      const webhook = await get(id);
      const missing = () => notThere("delivery", deliveryId);
      if (!UUID.test(deliveryId)) throw missing();
      if (!webhook.enabled) {
        throw new ApiError(409, "webhook_off", "This webhook is off. Turn it on first.");
      }
      // The same message with the same id. At least one attempt stays counted: a
      // waiting `data_changed` without any is the one new changes are added to.
      const [row] = await db
        .update(d)
        .set({
          status: "pending",
          attempts: sql`greatest(${d.attempts}, 1)`,
          nextAttemptAt: sql`now()`,
          error: null,
          responseStatus: null,
        })
        .where(
          sql`${d.id} = ${deliveryId}::uuid and ${d.webhookId} = ${id}::uuid
            and (${d.status} <> 'pending' or (${d.attempts} > 0 and ${d.error} is not null))`,
        )
        .returning();
      if (!row) {
        const [there] = await db
          .select({ id: d.id })
          .from(d)
          .where(sql`${d.id} = ${deliveryId}::uuid and ${d.webhookId} = ${id}::uuid`);
        if (!there) throw missing();
        throw new ApiError(409, "delivery_pending", "This message is about to be sent already.");
      }
      options.sender.poke();
      return toDelivery(row);
    },
  };
}
