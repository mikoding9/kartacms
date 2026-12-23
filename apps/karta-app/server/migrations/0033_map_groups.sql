-- Layer groups and display filters on maps (D-174, D-175).
ALTER TABLE "karta"."map_layers" ADD COLUMN "group_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."map_layers" ADD COLUMN "filter" jsonb;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD COLUMN "groups" jsonb DEFAULT '[]'::jsonb NOT NULL;