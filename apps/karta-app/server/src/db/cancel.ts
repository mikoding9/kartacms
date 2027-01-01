/**
 * Ends the queries of clients that have gone (D-250), over a connection that is
 * open anyway: never more than one at a time, for as many queries as have
 * gathered since the last.
 *
 * PostgreSQL cancels whatever a connection runs when the word arrives, so it must
 * never arrive late and end the query of whoever comes next. A connection is
 * therefore not given back before `settled`: the word was withdrawn before it was
 * sent, or PostgreSQL has passed it on. One that waits for its next query ignores it.
 */
import type pg from "pg";

/** node-postgres has it, its types don't. */
const pidOf = (client: pg.ClientBase) => (client as unknown as { processID: number }).processID;

export class Canceller {
  private readonly direct = new WeakSet<pg.ClientBase>();
  /** Asked for, not yet sent. */
  private readonly due = new Set<number>();
  private sent = new Set<number>();
  private sending: Promise<boolean> = Promise.resolve(true);
  private busy = false;

  /** `pool` carries the word: not the one whose queries it ends, as that may be full. */
  constructor(private readonly pool: pg.Pool) {}

  /**
   * For each new connection: whether it leads to PostgreSQL itself. A pooler in
   * between makes up the process id, which may be another's.
   */
  async meet(client: pg.ClientBase): Promise<void> {
    const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
    if (rows[0]?.pid === pidOf(client)) this.direct.add(client);
  }

  cancel(client: pg.ClientBase): void {
    if (!this.direct.has(client)) return;
    this.due.add(pidOf(client));
    if (!this.busy) void this.run();
  }

  /** Resolves once no word can reach this connection any more; false if that isn't known. */
  async settled(client: pg.ClientBase): Promise<boolean> {
    const pid = pidOf(client);
    if (this.due.delete(pid) || !this.sent.has(pid)) return true;
    return this.sending;
  }

  private async run(): Promise<void> {
    this.busy = true;
    try {
      while (this.due.size > 0) {
        const client = await this.pool.connect();
        // Those that ended while this waited are no longer among them.
        this.sent = new Set(this.due);
        this.due.clear();
        if (this.sent.size === 0) {
          client.release();
          continue;
        }
        this.sending = client
          .query("select pg_cancel_backend(pid) from unnest($1::integer[]) as pid", [
            [...this.sent],
          ])
          .then(
            () => {
              client.release();
              return true;
            },
            (e: Error) => {
              client.release(e);
              return false;
            },
          );
        await this.sending;
        this.sent = new Set();
      }
    } catch {
      // No connection to send it on: the queries run to their own limit.
      this.due.clear();
    } finally {
      this.busy = false;
    }
  }
}
