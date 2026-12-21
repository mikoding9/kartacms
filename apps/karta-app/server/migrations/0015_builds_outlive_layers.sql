ALTER TABLE "karta"."builds" DROP CONSTRAINT "builds_layer_id_layers_id_fk";
--> statement-breakpoint
ALTER TABLE "karta"."builds" ALTER COLUMN "layer_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD CONSTRAINT "builds_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE set null ON UPDATE no action;