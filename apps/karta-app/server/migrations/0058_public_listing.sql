ALTER TABLE "karta"."layers" ADD COLUMN "listed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD COLUMN "listed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD COLUMN "taken_down" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- What is public already was listed until now (D-208).
UPDATE "karta"."layers" SET "listed" = true WHERE "visibility" = 'public';--> statement-breakpoint
UPDATE "karta"."maps" SET "listed" = true WHERE "visibility" = 'public';
