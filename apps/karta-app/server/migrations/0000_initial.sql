CREATE SCHEMA IF NOT EXISTS "karta";
--> statement-breakpoint
CREATE TYPE "karta"."basemap_type" AS ENUM('vector_style', 'raster_tiles');--> statement-breakpoint
CREATE TYPE "karta"."layer_kind" AS ENUM('vector', 'raster');--> statement-breakpoint
CREATE TYPE "karta"."layer_mode" AS ENUM('live', 'cached', 'published');--> statement-breakpoint
CREATE TYPE "karta"."layer_source_type" AS ENUM('postgis_table', 'upload', 'remote');--> statement-breakpoint
CREATE TYPE "karta"."visibility" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TABLE "karta"."basemaps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"type" "karta"."basemap_type" NOT NULL,
	"url" text NOT NULL,
	"attribution" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."layers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"kind" "karta"."layer_kind" NOT NULL,
	"source_type" "karta"."layer_source_type" NOT NULL,
	"source_schema" text,
	"source_table" text,
	"geometry_column" text,
	"srid" integer,
	"primary_key" text,
	"mode" "karta"."layer_mode" DEFAULT 'live' NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"cache_max_age_seconds" integer,
	"visibility" "karta"."visibility" DEFAULT 'private' NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"attribution" text,
	"licence" text,
	"extent" double precision[4],
	"min_zoom" smallint DEFAULT 0 NOT NULL,
	"max_zoom" smallint DEFAULT 22 NOT NULL,
	"default_style_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."styles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"layer_id" uuid NOT NULL,
	"name" text NOT NULL,
	"spec" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD CONSTRAINT "layers_default_style_id_styles_id_fk" FOREIGN KEY ("default_style_id") REFERENCES "karta"."styles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."styles" ADD CONSTRAINT "styles_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "basemaps_name_key" ON "karta"."basemaps" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "basemaps_one_default" ON "karta"."basemaps" USING btree ("is_default") WHERE "karta"."basemaps"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "layers_slug_key" ON "karta"."layers" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "layers_source_table_key" ON "karta"."layers" USING btree ("source_schema","source_table") WHERE "karta"."layers"."source_table" is not null;--> statement-breakpoint
CREATE INDEX "styles_layer_id_idx" ON "karta"."styles" USING btree ("layer_id");