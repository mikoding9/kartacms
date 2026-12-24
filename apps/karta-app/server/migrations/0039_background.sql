CREATE TABLE "karta"."background_status" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_round_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "background_status_one_row" CHECK ("karta"."background_status"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" ADD COLUMN "run_token" uuid;--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" ADD COLUMN "run_attempt" integer;--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" ADD COLUMN "hatchet_run_id" text;--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" ADD COLUMN "run_by_hand" boolean DEFAULT false NOT NULL;--> statement-breakpoint
INSERT INTO "karta"."background_status" ("id") VALUES (1);
