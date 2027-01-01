-- Hand-written: tells open panels that the bell may have something new (D-278): a schedule
-- whose run failed or no longer counts as failed, and a webhook that was turned off after
-- failing, or is on again. The notification says only which of the two to ask for again.
CREATE FUNCTION karta.notify_notices() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_notify('karta_notices', TG_ARGV[0]);
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION karta.notify_notices() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER layer_schedules_notify_notices
  AFTER UPDATE OF last_status, last_ended_at, enabled, failures ON karta.layer_schedules
  FOR EACH ROW WHEN (
    'failed' IN (OLD.last_status, NEW.last_status)
    AND (OLD.last_status, OLD.last_ended_at, OLD.enabled, OLD.failures)
      IS DISTINCT FROM (NEW.last_status, NEW.last_ended_at, NEW.enabled, NEW.failures)
  ) EXECUTE FUNCTION karta.notify_notices('schedules');
--> statement-breakpoint
CREATE TRIGGER layer_schedules_notify_removed AFTER DELETE ON karta.layer_schedules
  FOR EACH ROW WHEN (OLD.last_status = 'failed')
  EXECUTE FUNCTION karta.notify_notices('schedules');
--> statement-breakpoint
CREATE TRIGGER webhooks_notify_notices AFTER UPDATE OF stopped_at ON karta.webhooks
  FOR EACH ROW WHEN (OLD.stopped_at IS DISTINCT FROM NEW.stopped_at)
  EXECUTE FUNCTION karta.notify_notices('webhooks');
--> statement-breakpoint
CREATE TRIGGER webhooks_notify_removed AFTER DELETE ON karta.webhooks
  FOR EACH ROW WHEN (OLD.stopped_at IS NOT NULL)
  EXECUTE FUNCTION karta.notify_notices('webhooks');
