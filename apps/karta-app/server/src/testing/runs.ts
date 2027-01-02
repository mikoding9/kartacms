/** Runs in the real queue, for tests whose jobs come from the fake one. */
import type { TestDatabase } from "./pg.js";

/** Adds a run that no worker of a test takes, and resolves to its id. */
export async function addRun(testDb: TestDatabase): Promise<string> {
  const { rows } = await testDb.query(
    "karta_app",
    `select task_id as id from workhorse.enqueue_batch_v1('[{"type": "noop", "queue": "test", "payload": {}}]')`,
  );
  return rows[0].id;
}

/** The run ends, as when its worker has died for the last time. */
export const endRun = (testDb: TestDatabase, id: string, state = "failed") =>
  testDb.query(
    "superuser",
    `with gone as (delete from workhorse.task_runtime where task_id = $1)
     insert into workhorse.task_outcome (task_id, state, current_attempt, fence_token, run_at, error)
     values ($1, $2, 1, 1, now(), '{}')`,
    [id, state],
  );
