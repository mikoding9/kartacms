CREATE TABLE "karta"."map_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"map_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"base_revision" integer NOT NULL,
	"doc" jsonb,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."map_drafts" ADD CONSTRAINT "map_drafts_map_id_maps_id_fk" FOREIGN KEY ("map_id") REFERENCES "karta"."maps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."map_drafts" ADD CONSTRAINT "map_drafts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "karta"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "map_drafts_map_user_key" ON "karta"."map_drafts" USING btree ("map_id","user_id");--> statement-breakpoint
CREATE INDEX "map_drafts_user_id_idx" ON "karta"."map_drafts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "map_drafts_updated_at_idx" ON "karta"."map_drafts" USING btree ("updated_at");