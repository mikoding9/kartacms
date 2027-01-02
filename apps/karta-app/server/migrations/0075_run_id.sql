-- Hand-written: a run is known by its id in the job queue, whichever queue that is. The new
-- queue knows none of the runs of the one before it, so whatever was unfinished ends here.
-- A schedule already had `run_id` for its run under way; the queue gives that id now.
ALTER TABLE "karta"."jobs" RENAME COLUMN "hatchet_run_id" TO "run_id";--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" DROP COLUMN "hatchet_run_id";--> statement-breakpoint
UPDATE karta.jobs
SET status = 'failed', finished_at = now(), updated_at = now(),
  error = 'Karta was upgraded before this job finished. Start it again.'
WHERE status IN ('queued', 'running');
--> statement-breakpoint
-- A run under way is asked for again: the next round takes it.
UPDATE karta.layer_schedules
SET run_id = NULL, run_token = NULL, run_attempt = NULL, run_seen_at = NULL, job_id = NULL,
  last_status = NULL, last_error = NULL, run_requested_at = now()
WHERE run_id IS NOT NULL;
--> statement-breakpoint
-- Whose turn a new run is, in a queue that serves people in turns; karta-app and the worker
-- both add runs. A person's run comes one turn after their last one that waits, and never
-- before the turn that is being served, so that nobody can go first for ever. Workhorse starts
-- the highest priority first, from 100 to -100. In plpgsql, because the schema `workhorse`
-- is installed after the migrations.
CREATE FUNCTION karta.queue_turn(queue text, person text) RETURNS integer
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN (
    WITH waiting AS (
      SELECT r.priority AS turn, 'person:' || person = ANY (t.tags) AS own
      FROM workhorse.task_runtime r JOIN workhorse.task t ON t.id = r.task_id
      WHERE r.queue_name = queue AND r.state = 'ready'
    )
    SELECT greatest(-100, least(coalesce(max(turn), 100), min(turn) FILTER (WHERE own) - 1))
    FROM waiting
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION karta.queue_turn(text, text) FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['karta_app', 'karta_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION karta.queue_turn(text, text) TO %I', role_name);
    END IF;
  END LOOP;
END;
$$;
