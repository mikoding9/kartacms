-- Hand-written: triggers that write a webhook's messages with the change they
-- tell of (D-177), whoever makes it: karta-app or the worker.
--
-- What holds for all of them:
-- * They never make the change fail: an error is a warning in PostgreSQL's log.
-- * They never make it wait for a message being sent. The sender claims a
--   message in one short statement and sends it after that. Webhooks are only
--   locked FOR KEY SHARE, which no other change to one conflicts with but its
--   deletion, and one being deleted is skipped. lock_timeout is for what is
--   left, such as someone locking the whole table by hand.
-- * They run as their owner, so neither runtime role needs rights for them. The
--   search path is fixed, every name is qualified, and nobody else may
--   execute them, which also keeps them off tables that others own.
-- * A message says what D-177 lists and no more: no job's error text, file
--   names, tables, addresses or people.

-- One message to each webhook that wants the event. p_layer is the layer a
-- webhook for chosen layers looks for; map events are for every webhook.
CREATE FUNCTION karta.tell_webhooks(p_event text, p_subject uuid, p_layer uuid, p_data jsonb) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO karta.webhook_deliveries (webhook_id, event, subject_id, payload, next_attempt_at)
  SELECT w.id, p_event, p_subject,
    jsonb_build_object(
      'type', p_event,
      'timestamp', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'data', p_data
    ),
    -- Data often changes many times in a row: wait, and tell it once.
    CASE WHEN p_event = 'layer.data_changed' THEN now() + interval '1 minute' ELSE now() END
  FROM (
    SELECT id FROM karta.webhooks
    WHERE enabled AND p_event = ANY (events)
      AND (layer_ids IS NULL OR p_layer = ANY (layer_ids) OR p_event LIKE 'map.%')
    ORDER BY id
    FOR KEY SHARE SKIP LOCKED
  ) w
  -- now() is the transaction's start: once per transaction, however many
  -- statements a save takes.
  WHERE p_event = 'layer.data_changed' OR NOT EXISTS (
    SELECT 1 FROM karta.webhook_deliveries d
    WHERE d.webhook_id = w.id AND d.created_at = now()
      AND d.event = p_event AND d.subject_id = p_subject
  )
  -- The update, rather than DO NOTHING, locks the waiting message until this
  -- change commits. The sender skips it meanwhile, so it never goes out before
  -- the change can be seen.
  ON CONFLICT (webhook_id, subject_id)
    WHERE event = 'layer.data_changed' AND status = 'pending' AND attempts = 0
    DO UPDATE SET payload = excluded.payload
$fn$;
--> statement-breakpoint
CREATE FUNCTION karta.webhook_layer_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
DECLARE
  r karta.layers;
BEGIN
  IF TG_OP = 'DELETE' THEN
    r := OLD;
  ELSE
    r := NEW;
  END IF;
  -- Made in this transaction: `layer.created` says it all.
  IF TG_OP = 'UPDATE' AND r.created_at = now() THEN
    RETURN NULL;
  END IF;
  PERFORM karta.tell_webhooks(TG_ARGV[0], r.id, r.id, jsonb_build_object(
    'id', r.id, 'slug', r.slug, 'title', r.title, 'visibility', r.visibility));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'webhooks: % was not told: % (%)', TG_ARGV[0], SQLERRM, SQLSTATE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION karta.webhook_style_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
BEGIN
  PERFORM karta.tell_webhooks('layer.updated', l.id, l.id, jsonb_build_object(
    'id', l.id, 'slug', l.slug, 'title', l.title, 'visibility', l.visibility))
  FROM karta.layers l
  WHERE l.id = NEW.layer_id AND l.created_at <> now();
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'webhooks: layer.updated was not told: % (%)', SQLERRM, SQLSTATE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION karta.webhook_map_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
DECLARE
  r karta.maps;
BEGIN
  IF TG_OP = 'DELETE' THEN
    r := OLD;
  ELSE
    r := NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND r.created_at = now() THEN
    RETURN NULL;
  END IF;
  PERFORM karta.tell_webhooks(TG_ARGV[0], r.id, NULL, jsonb_build_object(
    'id', r.id, 'slug', r.slug, 'title', r.title, 'visibility', r.visibility));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'webhooks: % was not told: % (%)', TG_ARGV[0], SQLERRM, SQLSTATE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
-- Per statement: a save rewrites all the rows of a map. `changed` is the
-- trigger's transition table. A map being deleted is no longer found.
CREATE FUNCTION karta.webhook_map_layers_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
BEGIN
  PERFORM karta.tell_webhooks('map.updated', m.id, NULL, jsonb_build_object(
    'id', m.id, 'slug', m.slug, 'title', m.title, 'visibility', m.visibility))
  FROM karta.maps m
  WHERE m.id IN (SELECT map_id FROM changed) AND m.created_at <> now();
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'webhooks: map.updated was not told: % (%)', SQLERRM, SQLSTATE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION karta.webhook_job_failed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
BEGIN
  PERFORM karta.tell_webhooks('job.failed', NEW.id, NEW.layer_id, jsonb_build_object(
    'id', NEW.id,
    'job_type', NEW.type,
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
REVOKE ALL ON FUNCTION
  karta.tell_webhooks(text, uuid, uuid, jsonb),
  karta.webhook_layer_change(),
  karta.webhook_style_change(),
  karta.webhook_map_change(),
  karta.webhook_map_layers_change(),
  karta.webhook_job_failed()
FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER webhook_layer_created AFTER INSERT ON karta.layers
  FOR EACH ROW EXECUTE FUNCTION karta.webhook_layer_change('layer.created');
--> statement-breakpoint
CREATE TRIGGER webhook_layer_deleted AFTER DELETE ON karta.layers
  FOR EACH ROW EXECUTE FUNCTION karta.webhook_layer_change('layer.deleted');
--> statement-breakpoint
-- Not the thumbnail, the revision (a cache key), or what comes with the data.
CREATE TRIGGER webhook_layer_updated AFTER UPDATE ON karta.layers
  FOR EACH ROW WHEN (
    (OLD.slug, OLD.title, OLD.description, OLD.attribution, OLD.licence, OLD.keywords, OLD.contact,
     OLD.visibility, OLD.fields, OLD.popup_title, OLD.feature_id_column, OLD.time_attribute,
     OLD.search_attributes, OLD.default_style_id, OLD.mode, OLD.cache_max_age_seconds,
     OLD.min_zoom, OLD.max_zoom)
    IS DISTINCT FROM
    (NEW.slug, NEW.title, NEW.description, NEW.attribution, NEW.licence, NEW.keywords, NEW.contact,
     NEW.visibility, NEW.fields, NEW.popup_title, NEW.feature_id_column, NEW.time_attribute,
     NEW.search_attributes, NEW.default_style_id, NEW.mode, NEW.cache_max_age_seconds,
     NEW.min_zoom, NEW.max_zoom)
  ) EXECUTE FUNCTION karta.webhook_layer_change('layer.updated');
--> statement-breakpoint
-- A new table, a new build in place of another, or a new revision that isn't
-- just another zoom range: a re-ingest, a refresh or a feature edit (rule 4).
CREATE TRIGGER webhook_layer_data_changed AFTER UPDATE ON karta.layers
  FOR EACH ROW WHEN (
    OLD.source_table IS DISTINCT FROM NEW.source_table
    OR OLD.current_build_id <> NEW.current_build_id
    OR (OLD.revision <> NEW.revision AND OLD.min_zoom = NEW.min_zoom AND OLD.max_zoom = NEW.max_zoom)
  ) EXECUTE FUNCTION karta.webhook_layer_change('layer.data_changed');
--> statement-breakpoint
CREATE TRIGGER webhook_style_updated AFTER UPDATE OF spec ON karta.styles
  FOR EACH ROW WHEN (OLD.spec IS DISTINCT FROM NEW.spec)
  EXECUTE FUNCTION karta.webhook_style_change();
--> statement-breakpoint
CREATE TRIGGER webhook_map_created AFTER INSERT ON karta.maps
  FOR EACH ROW EXECUTE FUNCTION karta.webhook_map_change('map.created');
--> statement-breakpoint
CREATE TRIGGER webhook_map_deleted AFTER DELETE ON karta.maps
  FOR EACH ROW EXECUTE FUNCTION karta.webhook_map_change('map.deleted');
--> statement-breakpoint
-- Not the thumbnail, the owner, or which layers it opens.
CREATE TRIGGER webhook_map_updated AFTER UPDATE ON karta.maps
  FOR EACH ROW WHEN (
    (OLD.slug, OLD.title, OLD.description, OLD.keywords, OLD.visibility, OLD.basemap_id,
     OLD.no_basemap, OLD.view, OLD.groups, OLD.revision)
    IS DISTINCT FROM
    (NEW.slug, NEW.title, NEW.description, NEW.keywords, NEW.visibility, NEW.basemap_id,
     NEW.no_basemap, NEW.view, NEW.groups, NEW.revision)
  ) EXECUTE FUNCTION karta.webhook_map_change('map.updated');
--> statement-breakpoint
CREATE TRIGGER webhook_map_layers_added AFTER INSERT ON karta.map_layers
  REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION karta.webhook_map_layers_change();
--> statement-breakpoint
CREATE TRIGGER webhook_map_layers_updated AFTER UPDATE ON karta.map_layers
  REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION karta.webhook_map_layers_change();
--> statement-breakpoint
CREATE TRIGGER webhook_map_layers_removed AFTER DELETE ON karta.map_layers
  REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION karta.webhook_map_layers_change();
--> statement-breakpoint
CREATE TRIGGER webhook_job_failed AFTER UPDATE OF status ON karta.jobs
  FOR EACH ROW WHEN (NEW.status = 'failed' AND OLD.status <> 'failed')
  EXECUTE FUNCTION karta.webhook_job_failed();
--> statement-breakpoint
-- The worker's cleanup deletes old deliveries, by their age and status alone:
-- it can't read what they say. karta_app has its rights by default (0001).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (created_at, status), DELETE ON karta.webhook_deliveries TO karta_worker;
  END IF;
END $$;
