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
