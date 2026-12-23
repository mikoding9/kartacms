-- Generated, with the update added by hand: the layers a public map opens (D-170).
-- Only admins could make a map public until now, so each opens every layer on it.
ALTER TABLE "karta"."maps" ADD COLUMN "opened_layer_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
UPDATE karta.maps m
SET opened_layer_ids = ARRAY(
  SELECT ml.layer_id FROM karta.map_layers ml WHERE ml.map_id = m.id ORDER BY ml.position
)
WHERE m.visibility = 'public';
