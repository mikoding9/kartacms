-- The audit log is append-only for karta-app (D-145): it gets read/write on new
-- tables through default privileges, so take back UPDATE and DELETE. The
-- worker's cleanup task deletes rows past the retention period. Only if the
-- role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON karta.audit_events FROM karta_app;
    GRANT SELECT, INSERT ON karta.audit_events TO karta_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT, DELETE ON karta.audit_events TO karta_worker;
  END IF;
END $$;
--> statement-breakpoint
-- Every change to a job's status or progress is announced on karta_jobs
-- (D-145), whether karta-app or the worker wrote it, so /api/events can push
-- it to browsers. The notification is delivered only if the write commits.
CREATE FUNCTION karta.notify_job_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('karta_jobs', json_build_object(
    'id', NEW.id,
    'type', NEW.type,
    'status', NEW.status,
    'progress', NEW.progress,
    'createdBy', NEW.created_by,
    'layerId', NEW.layer_id,
    'uploadId', NEW.upload_id,
    'finishedAt', to_char(NEW.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )::text);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jobs_notify_change
  AFTER INSERT OR UPDATE OF status, progress, error, finished_at ON karta.jobs
  FOR EACH ROW EXECUTE FUNCTION karta.notify_job_change();
