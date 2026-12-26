-- The webhook message `job.failed` calls the job's type `type`, as the API does
-- (D-220). The rest of the function is as in 0035; replacing it keeps its
-- owner, its trigger and who may call it.
CREATE OR REPLACE FUNCTION karta.webhook_job_failed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
BEGIN
  PERFORM karta.tell_webhooks('job.failed', NEW.id, NEW.layer_id, jsonb_build_object(
    'id', NEW.id,
    'type', NEW.type,
    'layer', (
      SELECT jsonb_build_object(
        'id', l.id, 'slug', l.slug, 'title', l.title, 'visibility', l.visibility)
      FROM karta.layers l WHERE l.id = NEW.layer_id
    )));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'webhooks: job.failed was not told: % (%)', SQLERRM, SQLSTATE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
-- The messages kept for 30 days, so one that still waits or is sent again has the new name.
UPDATE karta.webhook_deliveries
SET payload = jsonb_set(payload #- '{data,job_type}', '{data,type}', payload #> '{data,job_type}')
WHERE event = 'job.failed' AND payload #> '{data,job_type}' IS NOT NULL;
