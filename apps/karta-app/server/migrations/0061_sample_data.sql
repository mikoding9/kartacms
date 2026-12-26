ALTER TABLE "karta"."maps" ADD COLUMN "sample_upload_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD COLUMN "sample" text;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD CONSTRAINT "maps_sample_upload_id_uploads_id_fk" FOREIGN KEY ("sample_upload_id") REFERENCES "karta"."uploads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "maps_sample_upload_id_key" ON "karta"."maps" USING btree ("sample_upload_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uploads_sample_key" ON "karta"."uploads" USING btree ("uploaded_by") WHERE "karta"."uploads"."sample" is not null and "karta"."uploads"."status" <> 'aborted';--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD CONSTRAINT "uploads_sample" CHECK ("karta"."uploads"."sample" in ('loading', 'ready', 'removing'));