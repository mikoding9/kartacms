CREATE TYPE "karta"."tile_encoding" AS ENUM('image', 'dem');--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD COLUMN "tiles_key" text;--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD COLUMN "tiles_size" bigint;--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD COLUMN "tile_encoding" "karta"."tile_encoding";--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD COLUMN "encoding" jsonb;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "raster" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "builds_tiles_key_key" ON "karta"."builds" USING btree ("tiles_key") WHERE "karta"."builds"."tiles_key" is not null;--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD CONSTRAINT "builds_raster_has_tiles" CHECK (("karta"."builds"."format" = 'cog') = ("karta"."builds"."tiles_key" is not null and "karta"."builds"."tile_encoding" is not null));--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD CONSTRAINT "builds_dem_has_encoding" CHECK (("karta"."builds"."tile_encoding" = 'dem') = ("karta"."builds"."encoding" is not null));