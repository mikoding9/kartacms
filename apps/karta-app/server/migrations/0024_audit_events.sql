CREATE TABLE "karta"."audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" uuid,
	"actor_label" text,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text,
	"title" text,
	"method" text NOT NULL,
	"route" text NOT NULL,
	"status" integer NOT NULL,
	"details" jsonb
);
--> statement-breakpoint
ALTER TABLE "karta"."audit_events" ADD CONSTRAINT "audit_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_at_idx" ON "karta"."audit_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "audit_events_entity_type_at_idx" ON "karta"."audit_events" USING btree ("entity_type","at");--> statement-breakpoint
CREATE INDEX "audit_events_actor_id_at_idx" ON "karta"."audit_events" USING btree ("actor_id","at");