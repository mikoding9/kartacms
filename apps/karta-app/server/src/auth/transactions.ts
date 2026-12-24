/**
 * better-auth makes a person and their account in one transaction, and changes a
 * password in another, but doesn't hand it to the hooks it calls meanwhile. A
 * hook that asked the pool for a second connection would wait for one that only
 * frees up when the hook is done: a dozen sign-ins at once would then hold every
 * connection, waiting for each other for ever.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../db/client.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function createAuthDb(db: Db) {
  const running = new AsyncLocalStorage<Tx>();
  const transaction: Db["transaction"] = (work, config) =>
    db.transaction((tx) => running.run(tx, () => work(tx)), config);
  const of = (target: () => Db | Tx, own: Partial<Db> = {}): Db =>
    new Proxy(db, {
      get(_, key) {
        if (Object.hasOwn(own, key)) return Reflect.get(own, key);
        const from = target();
        const value = Reflect.get(from, key, from);
        return typeof value === "function" ? value.bind(from) : value;
      },
    });
  return {
    /** For better-auth: the same database, whose transactions `hooks` finds. */
    adapter: of(() => db, { transaction }),
    /** For its hooks: the transaction they run in, or else the database. */
    hooks: of(() => running.getStore() ?? db),
  };
}
