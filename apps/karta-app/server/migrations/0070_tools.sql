CREATE TABLE "karta"."tools" (
	"name" text PRIMARY KEY NOT NULL,
	"manifest" jsonb,
	"manifest_hash" text,
	"state" text NOT NULL,
	"message" text,
	"seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tools_state" CHECK ("karta"."tools"."state" in ('ok', 'unreachable', 'invalid'))
);
--> statement-breakpoint
ALTER TABLE "karta"."recipes" DROP CONSTRAINT "recipes_stopped";--> statement-breakpoint
ALTER TABLE "karta"."recipes" ADD COLUMN "last_run" jsonb;--> statement-breakpoint
ALTER TABLE "karta"."recipes" ADD CONSTRAINT "recipes_stopped" CHECK ("karta"."recipes"."stopped" in ('row_rule', 'source_gone', 'no_access', 'tool_gone', 'tool_changed'));--> statement-breakpoint
-- Hand-written: the worker writes down which custom tools there are (D-255). Only where the
-- role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON karta.tools TO karta_worker;
  END IF;
END
$$;
