/**
 * Sends the messages that the triggers of migration 0035 write (D-177).
 *
 * A message is claimed in one short statement (`FOR UPDATE SKIP LOCKED`), which
 * counts the attempt and gives the claim a lease; no transaction is open while
 * it is sent. If the sender dies, the lease runs out and the message is due
 * again: it may arrive twice, with the same id, and is never lost. So replicas
 * share the work without a lock of their own.
 *
 * It looks when a message is written or a webhook is turned on or off (the
 * triggers of migration 0073 notify, whichever process did it), and when the
 * next message is due. Otherwise it asks once a minute, with one query (D-274).
 *
 * In `webhook_deliveries`, a pending row with attempts and no error is under
 * way, or about to be sent again by hand.
 *
 * Few are sent at once: a few for each webhook, and those that are failing
 * share fewer places, so a dead address holds up nobody else.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import type { Db } from "../db/client.js";
import type { SafePoster } from "../net/safe-post.js";
import { OutboundError } from "../net/types.js";
import { reason } from "../reason.js";
import type { SecretBox } from "../secrets.js";
import { signedHeaders } from "./sign.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The wait after each failed attempt; after the last one the delivery has failed. */
export const RETRY_DELAYS_MS = [
  5 * SECOND,
  5 * MINUTE,
  30 * MINUTE,
  2 * HOUR,
  5 * HOUR,
  10 * HOUR,
] as const;
/** How long one request may take. */
export const SEND_TIMEOUT_MS = 10 * SECOND;
/** When a claimed message is due again if nothing came of it: well past the timeout. */
const LEASE_SECONDS = 60;
/** A webhook that has failed for so many days is turned off. */
const STOP_AFTER_DAYS = 5;

const MAX_IN_FLIGHT = 10;
const MAX_FAILING_IN_FLIGHT = 4;
const MAX_PER_WEBHOOK = 2;

/** The channel on which the triggers of migration 0073 say that there may be something to do. */
export const WEBHOOKS_CHANNEL = "karta_webhooks";
/** The longest sleep while notifications come in: for one that was lost all the same. */
const SAFETY_MS = MINUTE;
/**
 * Between looks when nothing will wake the sender: no notifications come in, or a
 * due message couldn't be taken (a change holds it, or there is no free place).
 */
const POLL_MS = 3 * SECOND;
/** After an error of the database. */
const PAUSE_MS = 30 * SECOND;
/** How long `stop` waits for the requests under way. */
const STOP_GRACE_MS = 3 * SECOND;
/** And how long the outcomes then have to be recorded. */
const RECORD_GRACE_MS = 1 * SECOND;

/** The actor of what the sender does to a webhook, in the audit log. */
const ACTOR = "Webhooks";

interface Claimed extends Record<string, unknown> {
  id: string;
  webhook_id: string;
  event: string;
  payload: unknown;
  attempts: number;
  name: string;
  url: string;
  secret: Buffer;
}

export interface WebhookSender {
  start(): void;
  /** Starts no more, and gives what is under way a moment to finish: a few seconds, whatever happens. */
  stop(): Promise<void>;
  /** Looks for due messages now: after a notification, or when some may have been missed. Does nothing before `start`. */
  poke(): void;
  /** Sends what is due, and resolves when all of it has been tried (tests). */
  drain(): Promise<void>;
  /** Makes a test message and tries it once; the delivery's id, or null without such a webhook. */
  test(webhookId: string): Promise<string | null>;
}

export interface WebhookSenderOptions {
  poster: Pick<SafePoster, "post">;
  secrets: Pick<SecretBox, "decrypt">;
  audit?: Pick<AuditService, "record"> | undefined;
  log?: ((message: string) => void) | undefined;
  /** Whether notifications come in and lead to `poke`. While they don't, it looks every few seconds. */
  listening?: (() => boolean) | undefined;
  pollMs?: number | undefined;
  safetyMs?: number | undefined;
  stopGraceMs?: number | undefined;
}

export function createWebhookSender(db: Db, options: WebhookSenderOptions): WebhookSender {
  const log = options.log ?? (() => {});
  const listening = options.listening ?? (() => false);
  const pollMs = options.pollMs ?? POLL_MS;
  const safetyMs = options.safetyMs ?? SAFETY_MS;
  const abort = new AbortController();
  const inFlight = new Map<string, { webhookId: string; failing: boolean; done: Promise<void> }>();
  let running = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  /** The round under way, and whether another was asked for meanwhile. */
  let round: Promise<void> | undefined;
  let again = false;
  let broken = false;

  /** Claims due messages of webhooks that are failing, or that aren't. */
  async function claim(failing: boolean, limit: number): Promise<Claimed[]> {
    if (limit <= 0) return [];
    const busy: Record<string, number> = {};
    for (const { webhookId } of inFlight.values()) busy[webhookId] = (busy[webhookId] ?? 0) + 1;
    const { rows } = await db.execute<Claimed>(sql`
      with due as (
        select d.id from karta.webhooks w
        cross join lateral (
          select m.id, m.next_attempt_at from karta.webhook_deliveries m
          where m.webhook_id = w.id and m.status = 'pending' and m.next_attempt_at <= now()
          order by m.next_attempt_at
          limit greatest(0, ${MAX_PER_WEBHOOK}::int
            - coalesce((${JSON.stringify(busy)}::jsonb ->> w.id::text)::int, 0))
          for update of m skip locked
        ) d
        where w.enabled and (w.failing_since is not null) = ${failing}
        order by d.next_attempt_at
        limit ${limit}
      )
      update karta.webhook_deliveries m
      set attempts = m.attempts + 1, last_attempt_at = now(), error = null, response_status = null,
        next_attempt_at = now() + make_interval(secs => ${LEASE_SECONDS})
      from due, karta.webhooks w
      where m.id = due.id and w.id = m.webhook_id
      returning m.id, m.webhook_id, m.event, m.payload, m.attempts,
        w.name, w.url, w.secret_ciphertext as secret`);
    return rows;
  }

  /** What waits for a webhook that is off, and isn't under way. */
  const forDisabled = sql`
    from karta.webhooks w
    join karta.webhook_deliveries m on m.webhook_id = w.id
    where not w.enabled and m.status = 'pending'
      and (m.attempts = 0 or m.error is not null or m.next_attempt_at <= now())`;

  /** It is not sent, unless someone asks again. */
  async function dropForDisabled(): Promise<void> {
    await db.execute(sql`
      update karta.webhook_deliveries
      set status = 'failed', error = 'The webhook is turned off.'
      where id in (select m.id ${forDisabled} limit 1000 for update of m skip locked)`);
  }

  /**
   * How long until there is something to do, in ms: a message or a lease is due,
   * or something waits for a webhook that is off. Zero or less: now. By the
   * database's clock, which set those times.
   */
  async function untilDue(): Promise<number> {
    const { rows } = await db.execute<{ ms: number | null }>(sql`
      select (extract(epoch from least(
        (select min(next_attempt_at) from karta.webhook_deliveries where status = 'pending'),
        (select now() where exists (select 1 ${forDisabled}))
      ) - now()) * 1000)::float8 as ms`);
    return rows[0]?.ms ?? Number.POSITIVE_INFINITY;
  }

  /** One attempt: the status that came back, or why there is none. */
  async function attempt(m: Claimed): Promise<{ status: number | null; error: string | null }> {
    let secret: string;
    try {
      secret = options.secrets.decrypt(m.secret);
    } catch {
      return {
        status: null,
        error: "The signing secret can't be read with this KARTA_SECRETS_KEY. Make a new one.",
      };
    }
    const body = JSON.stringify(m.payload);
    try {
      const { status } = await options.poster.post(m.url, {
        headers: {
          "content-type": "application/json",
          ...signedHeaders(secret, { id: m.id, body, at: new Date() }),
        },
        body,
        signal: abort.signal,
      });
      if (status >= 200 && status < 300) return { status, error: null };
      const redirect = status >= 300 && status < 400;
      return {
        status,
        error: redirect
          ? `The server answered with a redirect (${status}), which is not followed.`
          : `The server answered with status ${status}.`,
      };
    } catch (e) {
      return {
        status: null,
        error: e instanceof OutboundError ? e.message : "The request failed.",
      };
    }
  }

  /** Only while the row is still this attempt's: a claim after the lease is another's. */
  const mine = (m: Claimed) =>
    sql`id = ${m.id}::uuid and attempts = ${m.attempts} and status = 'pending'`;

  // Each statement commits by itself. Deleting a webhook locks it and then its
  // deliveries; a transaction here that did the opposite could deadlock with it.
  async function record(
    m: Claimed,
    { status, error }: { status: number | null; error: string | null },
  ): Promise<void> {
    if (error === null) {
      await db.execute(sql`
        update karta.webhook_deliveries set status = 'delivered', response_status = ${status}
        where ${mine(m)}`);
      await db.execute(sql`
        update karta.webhooks set failing_since = null
        where id = ${m.webhook_id}::uuid and url = ${m.url} and failing_since is not null`);
      return;
    }
    // An unanswered request that this process cut off says nothing of the
    // receiver: another sender tries it at once.
    if (abort.signal.aborted && status === null) {
      await db.execute(sql`
        update karta.webhook_deliveries set next_attempt_at = now() where ${mine(m)}`);
      return;
    }
    const test = m.event === "test";
    const gone = status === 410 && !test;
    const delay = test || gone ? undefined : RETRY_DELAYS_MS[m.attempts - 1];
    // Up to a tenth more, so that what failed together isn't tried together.
    const wait = delay === undefined ? null : (delay * (1 + Math.random() / 10)) / 1000;
    await db.execute(sql`
      update karta.webhook_deliveries
      set response_status = ${status}, error = ${error},
        status = (case when ${wait}::float8 is null then 'failed' else 'pending' end)::karta.delivery_status,
        next_attempt_at = now() + make_interval(secs => coalesce(${wait}::float8, 0))
      where ${mine(m)}`);
    if (test) return;
    await db.execute(sql`
      update karta.webhooks set failing_since = now()
      where id = ${m.webhook_id}::uuid and url = ${m.url} and failing_since is null`);
    if (wait === null) await stopIfDead(m, gone);
  }

  /**
   * Turns the webhook off when its receiver says it is gone, or when a delivery
   * has used up its retries and nothing has worked for days. Judged then, and
   * not at each attempt, so one bad moment long after another doesn't end it.
   */
  async function stopIfDead(m: Claimed, gone: boolean): Promise<void> {
    const { rows } = await db.execute(sql`
      update karta.webhooks set enabled = false, stopped_at = now()
      where id = ${m.webhook_id}::uuid and url = ${m.url} and enabled
        and (${gone} or failing_since <= now() - make_interval(days => ${STOP_AFTER_DAYS}))
      returning id`);
    if (rows.length === 0) return;
    log(
      `Webhook ${m.webhook_id} was turned off: ${gone ? "its receiver is gone (410)" : `it has failed for ${STOP_AFTER_DAYS} days`}.`,
    );
    await options.audit
      ?.record({
        actorId: null,
        actorLabel: ACTOR,
        action: "stop",
        entityType: "webhook",
        entityId: m.webhook_id,
        title: m.name,
        method: "PATCH",
        route: "/api/webhooks/:id",
        status: 200,
        details: { reason: gone ? "gone" : "failing" },
      })
      .catch((e: unknown) => log(`audit: could not record a stopped webhook: ${reason(e)}`));
  }

  function send(m: Claimed, failing: boolean): Promise<void> {
    const done = attempt(m)
      .then((outcome) => record(m, outcome))
      // The lease runs out and the message is sent again.
      .catch((e: unknown) => log(`Webhooks: an outcome was not recorded: ${reason(e)}`))
      .finally(() => {
        inFlight.delete(m.id);
        if (running) pump();
      });
    inFlight.set(m.id, { webhookId: m.webhook_id, failing, done });
    return done;
  }

  async function fill(): Promise<void> {
    await dropForDisabled();
    // Those that work go first; the failing ones never take all the places.
    for (const failing of [false, true]) {
      if (stopped) return;
      const free = MAX_IN_FLIGHT - inFlight.size;
      const failingNow = [...inFlight.values()].filter((f) => f.failing).length;
      const limit = failing ? Math.min(free, MAX_FAILING_IN_FLIGHT - failingNow) : free;
      for (const m of await claim(failing, limit)) void send(m, failing);
    }
  }

  /** Sends what is due, and says how long to sleep then. */
  async function look(): Promise<number> {
    let wait = await untilDue();
    if (wait <= 0 && !stopped) {
      await fill();
      wait = await untilDue();
    }
    if (wait <= 0) return pollMs;
    // Never longer than that, so the wait for a retry also fits into a timer.
    return Math.min(Math.ceil(wait), listening() ? safetyMs : pollMs);
  }

  /** One round at a time; asked for during one, another follows. */
  function pump(): void {
    if (stopped) return;
    if (round) {
      again = true;
      return;
    }
    clearTimeout(timer);
    again = false;
    let sleepMs = PAUSE_MS;
    round = look()
      .then((ms) => {
        broken = false;
        sleepMs = ms;
      })
      .catch((e: unknown) => {
        if (!broken) log(`Webhooks: nothing could be sent: ${reason(e)}`);
        broken = true;
      })
      .finally(() => {
        round = undefined;
        if (stopped) return;
        if (again && !broken) return pump();
        if (!running) return;
        timer = setTimeout(pump, sleepMs);
        timer.unref();
      });
  }

  return {
    start() {
      running = true;
      pump();
    },

    async stop() {
      stopped = true;
      running = false;
      clearTimeout(timer);
      const all = (async () => {
        await round;
        await Promise.all([...inFlight.values()].map((f) => f.done));
      })();
      const graceMs = options.stopGraceMs ?? STOP_GRACE_MS;
      const grace = setTimeout(() => abort.abort(), graceMs);
      // With a database that doesn't answer, an outcome is not recorded: the
      // lease runs out and the message is sent again.
      let last: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        last = setTimeout(resolve, graceMs + RECORD_GRACE_MS);
      });
      await Promise.race([all, limit]);
      clearTimeout(grace);
      clearTimeout(last);
    },

    poke() {
      if (running) pump();
    },

    async drain() {
      for (;;) {
        await fill();
        if (inFlight.size === 0) return;
        await Promise.all([...inFlight.values()].map((f) => f.done));
      }
    },

    async test(webhookId) {
      const id = randomUUID();
      const payload = {
        type: "test",
        timestamp: new Date().toISOString(),
        data: { message: "A test from Karta." },
      };
      // Claimed from the start, so the loop leaves it alone.
      const { rows } = await db.execute<Claimed>(sql`
        with made as (
          insert into karta.webhook_deliveries
            (id, webhook_id, event, payload, attempts, last_attempt_at, next_attempt_at)
          select ${id}::uuid, w.id, 'test', ${JSON.stringify(payload)}::jsonb, 1, now(),
            now() + make_interval(secs => ${LEASE_SECONDS})
          from karta.webhooks w where w.id = ${webhookId}::uuid
          returning id, webhook_id, event, payload, attempts
        )
        select made.*, w.name, w.url, w.secret_ciphertext as secret
        from made join karta.webhooks w on w.id = made.webhook_id`);
      const [m] = rows;
      if (!m) return null;
      await record(m, await attempt(m));
      return id;
    },
  };
}
