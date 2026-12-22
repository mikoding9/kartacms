CREATE TABLE "karta"."map_roles" (
	"map_id" uuid NOT NULL,
	"role_id" uuid NOT NULL,
	"grants" boolean NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "map_roles_map_id_role_id_pk" PRIMARY KEY("map_id","role_id")
);
--> statement-breakpoint
ALTER TABLE "karta"."map_roles" ADD CONSTRAINT "map_roles_map_id_maps_id_fk" FOREIGN KEY ("map_id") REFERENCES "karta"."maps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."map_roles" ADD CONSTRAINT "map_roles_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "karta"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."map_roles" ADD CONSTRAINT "map_roles_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "map_roles_role_id_idx" ON "karta"."map_roles" USING btree ("role_id");