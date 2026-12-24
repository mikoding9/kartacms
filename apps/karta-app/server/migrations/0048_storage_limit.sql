CREATE TABLE "karta"."send_addresses" (
	"storage_key" text PRIMARY KEY NOT NULL,
	"counts_for" uuid,
	"size" bigint NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"cleaned_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD COLUMN "counts_for" uuid;--> statement-breakpoint
ALTER TABLE "karta"."send_addresses" ADD CONSTRAINT "send_addresses_counts_for_users_id_fk" FOREIGN KEY ("counts_for") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "send_addresses_counts_for_idx" ON "karta"."send_addresses" USING btree ("counts_for") WHERE "karta"."send_addresses"."cleaned_at" is null;--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD CONSTRAINT "uploads_counts_for_users_id_fk" FOREIGN KEY ("counts_for") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_created_by_idx" ON "karta"."attachments" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "uploads_counts_for_idx" ON "karta"."uploads" USING btree ("counts_for");--> statement-breakpoint
-- By hand: whose limit the files that are here already count for (D-196). A file that a
-- schedule fetched has no uploader, and counts for who set the schedule. An upload in parts
-- that arrived with another size has no file any more.
UPDATE "karta"."uploads" SET "counts_for" = "uploaded_by"
  WHERE "uploaded_by" IS NOT NULL
    AND NOT ("status" = 'failed' AND coalesce("error", '') LIKE 'The stored file has %');--> statement-breakpoint
UPDATE "karta"."uploads" u SET "counts_for" = s."set_by" FROM "karta"."layer_schedules" s
  WHERE s."layer_id" = u."schedule_layer_id" AND s."set_by" IS NOT NULL;
--> statement-breakpoint
-- The addresses to send one file to that may still work now. An attachment that is ready has
-- another key than its address had, and one from a zip never had an address.
INSERT INTO "karta"."send_addresses" ("storage_key", "counts_for", "size", "ends_at")
  SELECT "storage_key", "uploaded_by", "size", "created_at" + interval '1 hour'
  FROM "karta"."uploads"
  WHERE "part_size" IS NULL AND "schedule_layer_id" IS NULL
    AND "created_at" > now() - interval '1 hour'
  ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "karta"."send_addresses" ("storage_key", "counts_for", "size", "ends_at")
  SELECT coalesce('attachments/' || "layer_id" || '/' || "id" || '/original', "original_key"),
    "created_by", "size", "created_at" + interval '1 hour'
  FROM "karta"."attachments"
  WHERE "import_id" IS NULL AND "created_at" > now() - interval '1 hour'
  ON CONFLICT DO NOTHING;
