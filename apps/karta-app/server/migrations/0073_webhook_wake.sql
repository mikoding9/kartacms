-- Hand-written: wakes the webhook sender (D-274), so that it needn't keep asking.
-- Messages are written by the triggers of 0035, 0042 and 0044, for karta-app and
-- for the worker, so the notification comes from a trigger too. It goes out when
-- the change commits, once for each transaction, and says only "look again".
CREATE FUNCTION karta.notify_webhooks() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_notify('karta_webhooks', '');
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION karta.notify_webhooks() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER webhook_deliveries_notify_new AFTER INSERT ON karta.webhook_deliveries
  FOR EACH ROW WHEN (NEW.status = 'pending')
  EXECUTE FUNCTION karta.notify_webhooks();
--> statement-breakpoint
-- Sent again by hand, or due earlier than the senders know. Not a claim, which
-- moves the time back: each would wake every sender for nothing.
CREATE TRIGGER webhook_deliveries_notify_sooner
  AFTER UPDATE OF status, next_attempt_at ON karta.webhook_deliveries
  FOR EACH ROW WHEN (
    NEW.status = 'pending'
    AND (OLD.status <> 'pending' OR NEW.next_attempt_at < OLD.next_attempt_at)
  ) EXECUTE FUNCTION karta.notify_webhooks();
--> statement-breakpoint
-- Turned off too: what waits for it is then marked as failed.
CREATE TRIGGER webhooks_notify_enabled AFTER UPDATE OF enabled ON karta.webhooks
  FOR EACH ROW WHEN (OLD.enabled <> NEW.enabled)
  EXECUTE FUNCTION karta.notify_webhooks();
