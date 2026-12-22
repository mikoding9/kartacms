CREATE TYPE "karta"."build_format" AS ENUM('pmtiles', 'cog');--> statement-breakpoint
CREATE TYPE "karta"."tile_encoding" AS ENUM('image', 'dem');--> statement-breakpoint
CREATE TABLE "karta"."builds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"layer_id" uuid,
	"format" "karta"."build_format" NOT NULL,
	"storage_key" text NOT NULL,
	"size" bigint NOT NULL,
	"min_zoom" smallint NOT NULL,
	"max_zoom" smallint NOT NULL,
	"bounds" double precision[4],
	"job_id" uuid,
	"tiles_key" text,
	"tiles_size" bigint,
	"tile_encoding" "karta"."tile_encoding",
	"encoding" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "builds_raster_has_tiles" CHECK (("karta"."builds"."format" = 'cog') = ("karta"."builds"."tiles_key" is not null and "karta"."builds"."tile_encoding" is not null)),
	CONSTRAINT "builds_dem_has_encoding" CHECK (("karta"."builds"."tile_encoding" = 'dem') = ("karta"."builds"."encoding" is not null)),
	CONSTRAINT "builds_zoom_range" CHECK ("karta"."builds"."min_zoom" >= 0 and "karta"."builds"."min_zoom" <= "karta"."builds"."max_zoom")
);
--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD CONSTRAINT "builds_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD CONSTRAINT "builds_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "karta"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "builds_storage_key_key" ON "karta"."builds" USING btree ("storage_key");--> statement-breakpoint
CREATE UNIQUE INDEX "builds_tiles_key_key" ON "karta"."builds" USING btree ("tiles_key") WHERE "karta"."builds"."tiles_key" is not null;--> statement-breakpoint
CREATE INDEX "builds_layer_created_idx" ON "karta"."builds" USING btree ("layer_id","created_at");--> statement-breakpoint
CREATE INDEX "builds_superseded_idx" ON "karta"."builds" USING btree ("superseded_at") WHERE "karta"."builds"."superseded_at" is not null;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD CONSTRAINT "layers_current_build_id_builds_id_fk" FOREIGN KEY ("current_build_id") REFERENCES "karta"."builds"("id") ON DELETE no action ON UPDATE no action;