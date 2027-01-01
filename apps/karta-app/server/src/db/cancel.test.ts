import type pg from "pg";
import { expect, it } from "vitest";
import { Canceller } from "./cancel.js";

/** A connection that says it has process id `said`, while PostgreSQL gives it `real`. */
const connection = (said: number, real = said) =>
  ({ processID: said, query: async () => ({ rows: [{ pid: real }] }) }) as unknown as pg.ClientBase;

/** A pool with one connection, handed out when `free` resolves, that notes the ids it is sent. */
function sender(free: Promise<void>, fails = false) {
  const sent: number[][] = [];
  const released: unknown[] = [];
  const client = {
    query: async (_: string, [pids]: [number[]]) => {
      sent.push(pids);
      if (fails) throw new Error("lost");
    },
    release: (e?: Error) => released.push(e),
  };
  const pool = { connect: () => free.then(() => client) } as unknown as pg.Pool;
  return { canceller: new Canceller(pool), sent, released };
}

it("sends nothing for a connection through a pooler, whose process id is made up", async () => {
  const { canceller, sent } = sender(Promise.resolve());
  const pooled = connection(7, 4242);
  const direct = connection(8);
  await canceller.meet(pooled);
  await canceller.meet(direct);
  canceller.cancel(pooled);
  canceller.cancel(direct);
  expect(await canceller.settled(pooled)).toBe(true);
  await expect.poll(() => sent).toEqual([[8]]);
});

it("gathers what waits, and withdraws what has ended meanwhile", async () => {
  let free = () => {};
  const { canceller, sent } = sender(new Promise<void>((resolve) => (free = resolve)));
  const all = [connection(1), connection(2), connection(3)];
  for (const c of all) await canceller.meet(c);
  for (const c of all) canceller.cancel(c);
  // Query 2 ended by itself: its connection need not wait.
  expect(await canceller.settled(all[1] as pg.ClientBase)).toBe(true);
  free();
  await expect.poll(() => sent).toEqual([[1, 3]]);
});

it("says so when it isn't known whether the word still comes", async () => {
  const { canceller, sent, released } = sender(Promise.resolve(), true);
  const client = connection(1);
  await canceller.meet(client);
  canceller.cancel(client);
  await Promise.resolve();
  await Promise.resolve();
  expect(sent).toEqual([[1]]);
  expect(await canceller.settled(client)).toBe(false);
  await expect.poll(() => released).toEqual([expect.any(Error)]);
});

it("leaves the queries alone when it gets no connection to send the word on", async () => {
  const { canceller, sent } = sender(Promise.reject(new Error("none free")));
  const client = connection(1);
  await canceller.meet(client);
  canceller.cancel(client);
  expect(await canceller.settled(client)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  // And it isn't stuck: the next one is asked for again.
  canceller.cancel(client);
  expect(await canceller.settled(client)).toBe(true);
  expect(sent).toEqual([]);
});
