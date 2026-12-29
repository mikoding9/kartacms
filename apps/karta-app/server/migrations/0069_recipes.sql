CREATE TABLE "karta"."kept_layers" (
	"layer_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."recipe_sources" (
	"layer_id" uuid NOT NULL,
	"source_layer_id" uuid NOT NULL,
	"title" text NOT NULL,
	CONSTRAINT "recipe_sources_layer_id_source_layer_id_pk" PRIMARY KEY("layer_id","source_layer_id")
);
--> statement-breakpoint
CREATE TABLE "karta"."recipes" (
	"layer_id" uuid PRIMARY KEY NOT NULL,
	"recipe" jsonb NOT NULL,
	"follow" boolean DEFAULT true NOT NULL,
	"owner_id" uuid,
	"source_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"step_counts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"made_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stopped" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recipes_stopped" CHECK ("karta"."recipes"."stopped" in ('row_rule', 'source_gone', 'no_access'))
);
--> statement-breakpoint
ALTER TABLE "karta"."kept_layers" ADD CONSTRAINT "kept_layers_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."kept_layers" ADD CONSTRAINT "kept_layers_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "karta"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."recipe_sources" ADD CONSTRAINT "recipe_sources_layer_id_recipes_layer_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."recipes"("layer_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."recipes" ADD CONSTRAINT "recipes_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."recipes" ADD CONSTRAINT "recipes_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "kept_layers_owner_id_idx" ON "karta"."kept_layers" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "recipe_sources_source_layer_id_idx" ON "karta"."recipe_sources" USING btree ("source_layer_id");--> statement-breakpoint
CREATE INDEX "recipes_owner_id_idx" ON "karta"."recipes" USING btree ("owner_id");--> statement-breakpoint
-- Hand-written: the worker makes the layer, its recipe and its schedule in the transaction
-- that completes the job (D-253). Only where the role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT, INSERT, UPDATE ON karta.recipes TO karta_worker;
    GRANT SELECT, INSERT, DELETE ON karta.recipe_sources TO karta_worker;
    GRANT INSERT ON karta.layer_schedules TO karta_worker;
    GRANT SELECT, DELETE ON karta.kept_layers TO karta_worker;
  END IF;
END
$$;
