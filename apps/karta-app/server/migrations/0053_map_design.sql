CREATE TABLE "karta"."map_images" (
	"name" text PRIMARY KEY NOT NULL,
	"map_id" uuid,
	"created_by" uuid,
	"size" integer NOT NULL,
	"unused_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD COLUMN "design" jsonb;--> statement-breakpoint
ALTER TABLE "karta"."map_images" ADD CONSTRAINT "map_images_map_id_maps_id_fk" FOREIGN KEY ("map_id") REFERENCES "karta"."maps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."map_images" ADD CONSTRAINT "map_images_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "map_images_map_id_idx" ON "karta"."map_images" USING btree ("map_id");--> statement-breakpoint
CREATE INDEX "map_images_created_by_idx" ON "karta"."map_images" USING btree ("created_by");