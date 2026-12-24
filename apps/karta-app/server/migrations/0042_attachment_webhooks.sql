-- Hand-written: webhooks hear of attachments as a change to their layer (D-186).
-- What 0035 says of its triggers holds for these.

-- Per statement: deleting a layer's data hides all of its attachments at once.
-- `before` and `after` are the triggers' transition tables. One counts while
-- people see it: once it is ready, until it is deleted.
CREATE FUNCTION karta.webhook_attachments_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
DECLARE
  changed uuid[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT o.layer_id) INTO changed
    FROM before o
    WHERE o.status = 'ready' AND o.deleted_at IS NULL;
  ELSE
    SELECT array_agg(DISTINCT n.layer_id) INTO changed
    FROM after n JOIN before o ON o.id = n.id
    WHERE (n.status = 'ready' AND n.deleted_at IS NULL)
      <> (o.status = 'ready' AND o.deleted_at IS NULL);
  END IF;
  PERFORM karta.tell_webhooks('layer.updated', l.id, l.id, jsonb_build_object(
    'id', l.id, 'slug', l.slug, 'title', l.title, 'visibility', l.visibility))
  FROM karta.layers l
  WHERE l.id = ANY (changed) AND l.created_at <> now();
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'webhooks: layer.updated was not told: % (%)', SQLERRM, SQLSTATE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION karta.webhook_attachments_change() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER webhook_attachments_updated AFTER UPDATE ON karta.attachments
  REFERENCING OLD TABLE AS before NEW TABLE AS after
  FOR EACH STATEMENT EXECUTE FUNCTION karta.webhook_attachments_change();
--> statement-breakpoint
CREATE TRIGGER webhook_attachments_removed AFTER DELETE ON karta.attachments
  REFERENCING OLD TABLE AS before
  FOR EACH STATEMENT EXECUTE FUNCTION karta.webhook_attachments_change();
--> statement-breakpoint
-- The layer's own two settings, as its other settings in 0035.
CREATE TRIGGER webhook_layer_attachments_updated AFTER UPDATE ON karta.layers
  FOR EACH ROW WHEN (
    (OLD.attachments_enabled, OLD.attachments_private)
    IS DISTINCT FROM (NEW.attachments_enabled, NEW.attachments_private)
  ) EXECUTE FUNCTION karta.webhook_layer_change('layer.updated');
