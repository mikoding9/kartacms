ALTER TABLE "karta"."map_layers" ADD COLUMN "style" jsonb;--> statement-breakpoint
ALTER TABLE "karta"."map_layers" ADD COLUMN "below" text;--> statement-breakpoint
ALTER TABLE "karta"."map_layers" ADD CONSTRAINT "map_layers_below" CHECK ("karta"."map_layers"."below" in ('names', 'buildings'));