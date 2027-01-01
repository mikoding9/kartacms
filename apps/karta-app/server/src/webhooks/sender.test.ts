/** When the sender looks for messages (D-274), with a database that only says when the next is due. */
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client.js";
import { createWebhookSender, type WebhookSender } from "./sender.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

describe("when the webhook sender looks (D-274)", () => {
  const dialect = new PgDialect();
  let sender: WebhookSender;
  let hears: boolean;
  /** What the database answers: ms until the next message is due, null without any. */
  let due: () => number | null;
  /** The questions when the next is due, and all the other statements. */
  let looks: number;
  let others: number;

  const db = {
    async execute(query: SQL) {
      if (!dialect.sqlToQuery(query).sql.includes("as ms")) {
        others++;
        return { rows: [] };
      }
      looks++;
      return { rows: [{ ms: due() }] };
    },
  } as unknown as Db;

  beforeEach(() => {
    vi.useFakeTimers();
    hears = true;
    due = () => null;
    looks = 0;
    others = 0;
    sender = createWebhookSender(db, {
      poster: { post: async () => ({ status: 200 }) },
      secrets: { decrypt: () => "whsec_AAAA" },
      listening: () => hears,
    });
  });
  afterEach(async () => {
    await sender.stop();
    vi.useRealTimers();
  });

  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("asks one thing a minute while nothing waits", async () => {
    sender.start();
    await pass(10 * MINUTE);
    expect({ looks, others }).toEqual({ looks: 11, others: 0 });
  });

  it("asks every 3 seconds while no notifications come in", async () => {
    hears = false;
    due = () => 5 * 60 * MINUTE;
    sender.start();
    await pass(MINUTE);
    expect({ looks, others }).toEqual({ looks: 21, others: 0 });
  });

  it("sleeps until the next message is due", async () => {
    const at = Date.now() + 20 * SECOND;
    due = () => at - Date.now();
    sender.start();
    await pass(20 * SECOND - 1);
    expect({ looks, others }).toEqual({ looks: 1, others: 0 });
    await pass(1);
    expect(others).toBeGreaterThan(0);
  });

  it("sleeps no longer than a minute, however late the next is due", async () => {
    // Longer than a timer can be: Node would fire it at once, again and again.
    due = () => 2 ** 31 + MINUTE;
    const timers = vi.spyOn(globalThis, "setTimeout");
    sender.start();
    await pass(MINUTE - 1);
    expect(looks).toBe(1);
    await pass(1);
    expect(looks).toBe(2);
    expect(Math.max(...timers.mock.calls.map(([, ms]) => ms ?? 0))).toBe(MINUTE);
  });

  it("looks again after 3 seconds when a due message couldn't be taken", async () => {
    due = () => -1;
    sender.start();
    await pass(3 * SECOND - 1);
    expect(looks).toBe(2);
    await pass(1);
    expect(looks).toBe(4);
  });

  it("looks at once when woken, also during a look", async () => {
    sender.poke();
    await pass(0);
    expect(looks).toBe(0);
    sender.start();
    sender.poke();
    sender.poke();
    await pass(0);
    expect(looks).toBe(2);
    await pass(30 * SECOND);
    sender.poke();
    await pass(0);
    expect(looks).toBe(3);
    await sender.stop();
    sender.poke();
    await pass(10 * MINUTE);
    expect(looks).toBe(3);
  });

  it("waits half a minute after an error, unless it is woken", async () => {
    let down = true;
    due = () => {
      if (down) throw new Error("the database is starting up");
      return null;
    };
    sender.start();
    await pass(30 * SECOND - 1);
    expect(looks).toBe(1);
    await pass(1);
    expect(looks).toBe(2);
    down = false;
    sender.poke();
    await pass(0);
    expect(looks).toBe(3);
    await pass(MINUTE);
    expect(looks).toBe(4);
  });
});
