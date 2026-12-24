ALTER TABLE "karta"."teams" ADD COLUMN "personal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."teams" ADD COLUMN "personal_user_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."teams" ADD CONSTRAINT "teams_personal_user_id_users_id_fk" FOREIGN KEY ("personal_user_id") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "teams_personal_user_id_key" ON "karta"."teams" USING btree ("personal_user_id");