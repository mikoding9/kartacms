-- Hand-written: imports of photos from a zip (D-190).
--
-- The worker lists what is in the zip, adds the files as attachments, and deletes the
-- zip and old imports. karta_app starts them, and has its rights by default (0001).
-- Only where the role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON karta.attachment_import_files TO karta_worker;
    GRANT SELECT, UPDATE, DELETE ON karta.attachment_imports TO karta_worker;
    GRANT INSERT ON karta.attachments TO karta_worker;
    GRANT DELETE ON karta.uploads TO karta_worker;
  END IF;
END
$$;
--> statement-breakpoint
-- An import adds its files already `ready`, which 0042 doesn't tell of. Webhooks hear
-- of the whole import once, when it ends having added something. What 0035 says of its
-- triggers holds for this one.
CREATE FUNCTION karta.webhook_attachment_import_ended() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
BEGIN
  PERFORM karta.tell_webhooks('layer.updated', l.id, l.id, jsonb_build_object(
    'id', l.id, 'slug', l.slug, 'title', l.title, 'visibility', l.visibility))
  FROM karta.layers l
  WHERE l.id = NEW.layer_id AND EXISTS (
    SELECT 1 FROM karta.attachments a
    WHERE a.import_id = NEW.id AND a.status = 'ready' AND a.deleted_at IS NULL);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'webhooks: layer.updated was not told: % (%)', SQLERRM, SQLSTATE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION karta.webhook_attachment_import_ended() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER webhook_attachment_import_ended AFTER UPDATE OF status ON karta.attachment_imports
  FOR EACH ROW WHEN (OLD.status = 'importing' AND NEW.status IN ('done', 'stopped', 'failed'))
  EXECUTE FUNCTION karta.webhook_attachment_import_ended();
