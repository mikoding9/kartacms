-- Hand-written: which layers an admin's share of a map grants (D-168), export
-- and write permissions without a read, and team names unique regardless of case.
ALTER TABLE "karta"."map_teams" ADD COLUMN "granted_layer_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
-- Without read they meant nothing (D-099, D-125), but a later read would have revived them.
DELETE FROM "karta"."permissions" p
WHERE p."action" IN ('export', 'write') AND NOT EXISTS (
	SELECT 1 FROM "karta"."permissions" r
	WHERE r."team_id" = p."team_id" AND r."layer_id" = p."layer_id" AND r."action" = 'read'
);--> statement-breakpoint
-- What each admin's share gives today: the map's layers the team has no permission on.
UPDATE "karta"."map_teams" mt SET "granted_layer_ids" = ARRAY(
	SELECT ml."layer_id" FROM "karta"."map_layers" ml
	WHERE ml."map_id" = mt."map_id" AND NOT EXISTS (
		SELECT 1 FROM "karta"."permissions" p
		WHERE p."team_id" = mt."team_id" AND p."layer_id" = ml."layer_id" AND p."action" = 'read'
	)
	ORDER BY ml."position"
)
WHERE mt."grants";--> statement-breakpoint
-- Of teams whose names differ only by case, the oldest keeps its name; the
-- others get the first free "name (n)", within the 60 characters a name may have.
DO $$
DECLARE
  t record;
  suffix text;
  candidate text;
  n integer;
BEGIN
  FOR t IN
    SELECT id, name FROM (
      SELECT id, name, created_at,
        row_number() OVER (PARTITION BY lower(name) ORDER BY created_at, id) AS place
      FROM karta.teams
    ) twins
    WHERE place > 1
    ORDER BY created_at, id
  LOOP
    n := 2;
    LOOP
      suffix := ' (' || n || ')';
      candidate := rtrim(left(t.name, 60 - length(suffix))) || suffix;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM karta.teams o WHERE lower(o.name) = lower(candidate));
      n := n + 1;
    END LOOP;
    UPDATE karta.teams SET name = candidate WHERE id = t.id;
  END LOOP;
END $$;
--> statement-breakpoint
DROP INDEX "karta"."teams_name_key";--> statement-breakpoint
CREATE UNIQUE INDEX "teams_name_key" ON "karta"."teams" USING btree (lower("name"));
