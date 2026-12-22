CREATE TABLE "karta"."map_layers" (
	"map_id" uuid NOT NULL,
	"layer_id" uuid NOT NULL,
	"style_id" uuid,
	"position" integer NOT NULL,
	"visible" boolean DEFAULT true NOT NULL,
	"opacity" double precision DEFAULT 1 NOT NULL,
	CONSTRAINT "map_layers_map_id_layer_id_pk" PRIMARY KEY("map_id","layer_id"),
	CONSTRAINT "map_layers_opacity_range" CHECK ("karta"."map_layers"."opacity" >= 0 and "karta"."map_layers"."opacity" <= 1)
);
--> statement-breakpoint
CREATE TABLE "karta"."maps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"owner_id" uuid,
	"basemap_id" uuid,
	"no_basemap" boolean DEFAULT false NOT NULL,
	"visibility" "karta"."visibility" DEFAULT 'private' NOT NULL,
	"view" jsonb,
	"keywords" text[] DEFAULT '{}'::text[] NOT NULL,
	"thumbnail_id" uuid,
	"thumbnail_type" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."map_layers" ADD CONSTRAINT "map_layers_map_id_maps_id_fk" FOREIGN KEY ("map_id") REFERENCES "karta"."maps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."map_layers" ADD CONSTRAINT "map_layers_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."map_layers" ADD CONSTRAINT "map_layers_style_id_styles_id_fk" FOREIGN KEY ("style_id") REFERENCES "karta"."styles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD CONSTRAINT "maps_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD CONSTRAINT "maps_basemap_id_basemaps_id_fk" FOREIGN KEY ("basemap_id") REFERENCES "karta"."basemaps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "map_layers_position_key" ON "karta"."map_layers" USING btree ("map_id","position");--> statement-breakpoint
CREATE INDEX "map_layers_layer_id_idx" ON "karta"."map_layers" USING btree ("layer_id");--> statement-breakpoint
CREATE INDEX "map_layers_style_id_idx" ON "karta"."map_layers" USING btree ("style_id");--> statement-breakpoint
CREATE UNIQUE INDEX "maps_slug_key" ON "karta"."maps" USING btree ("slug");