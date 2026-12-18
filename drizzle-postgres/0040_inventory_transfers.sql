CREATE TABLE "inventory_transfer_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"transfer_id" integer NOT NULL,
	"document_line_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"product_code" text NOT NULL,
	"product_name" text NOT NULL,
	"unit" text NOT NULL,
	"source_batch_number" text DEFAULT '' NOT NULL,
	"target_batch_number" text DEFAULT '' NOT NULL,
	"source_movement_id" integer,
	"target_movement_id" integer,
	"source_quantity_before" numeric(20, 6),
	"target_quantity_before" numeric(20, 6),
	"source_cost_before" numeric(20, 6),
	"target_cost_before" numeric(20, 6),
	"target_cost_after" numeric(20, 6),
	"valuation_rounding_difference" numeric(42, 12),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_transfer_lines_unit_check" CHECK (char_length(btrim("inventory_transfer_lines"."unit"))>0)
);
--> statement-breakpoint
CREATE TABLE "inventory_transfer_requests" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"request_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"actor_user_id" integer NOT NULL,
	"response_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory_transfers" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"document_id" integer NOT NULL,
	"reversal_document_id" integer,
	"reversal_reason" text,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_transfers_reversal_check" CHECK (("inventory_transfers"."reversal_document_id" IS NULL AND "inventory_transfers"."reversal_reason" IS NULL) OR ("inventory_transfers"."reversal_document_id" IS NOT NULL AND char_length("inventory_transfers"."reversal_reason")>=4))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_transfers_identity_company_uidx" ON "inventory_transfers" USING btree ("id","company_id");--> statement-breakpoint
ALTER TABLE "inventory_transfer_lines" ADD CONSTRAINT "inventory_transfer_lines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfer_lines" ADD CONSTRAINT "inventory_transfer_lines_parent_fk" FOREIGN KEY ("transfer_id","company_id") REFERENCES "public"."inventory_transfers"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfer_lines" ADD CONSTRAINT "inventory_transfer_lines_document_fk" FOREIGN KEY ("document_line_id","company_id") REFERENCES "public"."inventory_document_lines"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfer_lines" ADD CONSTRAINT "inventory_transfer_lines_product_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfer_lines" ADD CONSTRAINT "inventory_transfer_lines_out_fk" FOREIGN KEY ("source_movement_id","company_id") REFERENCES "public"."inventory_movements"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfer_lines" ADD CONSTRAINT "inventory_transfer_lines_in_fk" FOREIGN KEY ("target_movement_id","company_id") REFERENCES "public"."inventory_movements"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfer_requests" ADD CONSTRAINT "inventory_transfer_requests_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfer_requests" ADD CONSTRAINT "inventory_transfer_requests_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfers" ADD CONSTRAINT "inventory_transfers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfers" ADD CONSTRAINT "inventory_transfers_document_fk" FOREIGN KEY ("document_id","company_id") REFERENCES "public"."inventory_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transfers" ADD CONSTRAINT "inventory_transfers_reversal_fk" FOREIGN KEY ("reversal_document_id","company_id") REFERENCES "public"."inventory_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_transfer_lines_document_uidx" ON "inventory_transfer_lines" USING btree ("document_line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_transfer_lines_source_movement_uidx" ON "inventory_transfer_lines" USING btree ("source_movement_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_transfer_lines_target_movement_uidx" ON "inventory_transfer_lines" USING btree ("target_movement_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_transfer_requests_company_uidx" ON "inventory_transfer_requests" USING btree ("company_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_transfers_document_uidx" ON "inventory_transfers" USING btree ("document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_transfers_reversal_uidx" ON "inventory_transfers" USING btree ("reversal_document_id");
