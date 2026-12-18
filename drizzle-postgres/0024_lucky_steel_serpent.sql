CREATE TABLE "data_import_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"source_document_id" text NOT NULL,
	"target_type" text NOT NULL,
	"source_provider" text DEFAULT '' NOT NULL,
	"file_hash" text NOT NULL,
	"file_format" text NOT NULL,
	"status" text DEFAULT 'analyzing' NOT NULL,
	"ai_provider" text DEFAULT '' NOT NULL,
	"ai_model" text DEFAULT '' NOT NULL,
	"mapping_json" text DEFAULT '{}' NOT NULL,
	"summary_json" text DEFAULT '{}' NOT NULL,
	"error_message" text,
	"created_by_user_id" integer NOT NULL,
	"created_by_name" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"committed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_import_batches_target_type_check" CHECK ("data_import_batches"."target_type" IN ('customers','orders')),
	CONSTRAINT "data_import_batches_file_hash_check" CHECK ("data_import_batches"."file_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "data_import_batches_file_format_check" CHECK ("data_import_batches"."file_format" IN ('csv','xlsx','json')),
	CONSTRAINT "data_import_batches_status_check" CHECK ("data_import_batches"."status" IN ('analyzing','ready','committing','committed','failed','cancelled')),
	CONSTRAINT "data_import_batches_revision_check" CHECK ("data_import_batches"."revision" > 0),
	CONSTRAINT "data_import_batches_committed_state_check" CHECK ((
    "data_import_batches"."status" = 'committed' AND "data_import_batches"."committed_at" IS NOT NULL
  ) OR (
    "data_import_batches"."status" <> 'committed' AND "data_import_batches"."committed_at" IS NULL
  ))
);
--> statement-breakpoint
CREATE TABLE "data_import_rows" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"batch_id" text NOT NULL,
	"source_sheet" text DEFAULT '' NOT NULL,
	"source_row_number" integer NOT NULL,
	"row_key" text NOT NULL,
	"target_type" text NOT NULL,
	"raw_encrypted" text NOT NULL,
	"normalized_json" text DEFAULT '{}' NOT NULL,
	"proposed_json" text DEFAULT '{}' NOT NULL,
	"warnings_json" text DEFAULT '[]' NOT NULL,
	"customer_group_id" integer,
	"customer_id" integer,
	"org_unit_id" integer,
	"confidence" double precision DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"imported_customer_id" integer,
	"imported_order_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_import_rows_target_type_check" CHECK ("data_import_rows"."target_type" IN ('customers','orders')),
	CONSTRAINT "data_import_rows_status_check" CHECK ("data_import_rows"."status" IN ('pending','ready','blocked','committed','skipped')),
	CONSTRAINT "data_import_rows_source_number_check" CHECK ("data_import_rows"."source_row_number" > 0),
	CONSTRAINT "data_import_rows_confidence_check" CHECK ("data_import_rows"."confidence" >= 0 AND "data_import_rows"."confidence" <= 1),
	CONSTRAINT "data_import_rows_customer_scope_check" CHECK ("data_import_rows"."customer_id" IS NULL OR "data_import_rows"."customer_group_id" IS NOT NULL),
	CONSTRAINT "data_import_rows_org_unit_scope_check" CHECK ("data_import_rows"."org_unit_id" IS NULL OR ("data_import_rows"."customer_id" IS NOT NULL AND "data_import_rows"."customer_group_id" IS NOT NULL)),
	CONSTRAINT "data_import_rows_result_state_check" CHECK ((
    "data_import_rows"."status" = 'committed' AND (
      ("data_import_rows"."target_type" = 'customers' AND "data_import_rows"."imported_customer_id" IS NOT NULL AND "data_import_rows"."imported_order_id" IS NULL)
      OR ("data_import_rows"."target_type" = 'orders' AND "data_import_rows"."imported_order_id" IS NOT NULL AND "data_import_rows"."imported_customer_id" IS NULL)
    )
  ) OR (
    "data_import_rows"."status" <> 'committed' AND "data_import_rows"."imported_customer_id" IS NULL AND "data_import_rows"."imported_order_id" IS NULL
  ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "data_import_batches_identity_company_uidx" ON "data_import_batches" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "data_import_batches_identity_target_company_uidx" ON "data_import_batches" USING btree ("id","target_type","company_id");--> statement-breakpoint
ALTER TABLE "data_import_batches" ADD CONSTRAINT "data_import_batches_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_batches" ADD CONSTRAINT "data_import_batches_source_document_id_source_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."source_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_batches" ADD CONSTRAINT "data_import_batches_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_batches" ADD CONSTRAINT "data_import_batches_document_company_fk" FOREIGN KEY ("source_document_id","company_id") REFERENCES "public"."source_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_batch_id_data_import_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."data_import_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_customer_group_id_customer_groups_id_fk" FOREIGN KEY ("customer_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_org_unit_id_customer_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."customer_org_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_imported_customer_id_customers_id_fk" FOREIGN KEY ("imported_customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_imported_order_id_orders_id_fk" FOREIGN KEY ("imported_order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_batch_target_company_fk" FOREIGN KEY ("batch_id","target_type","company_id") REFERENCES "public"."data_import_batches"("id","target_type","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_group_company_fk" FOREIGN KEY ("customer_group_id","company_id") REFERENCES "public"."customer_groups"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_customer_scope_fk" FOREIGN KEY ("customer_id","customer_group_id","company_id") REFERENCES "public"."customers"("id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_org_unit_scope_fk" FOREIGN KEY ("org_unit_id","customer_id","customer_group_id","company_id") REFERENCES "public"."customer_org_units"("id","customer_id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_imported_customer_company_fk" FOREIGN KEY ("imported_customer_id","company_id") REFERENCES "public"."customers"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_import_rows" ADD CONSTRAINT "data_import_rows_imported_order_company_fk" FOREIGN KEY ("imported_order_id","company_id") REFERENCES "public"."orders"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "data_import_batches_company_status_created_idx" ON "data_import_batches" USING btree ("company_id","status","created_at");--> statement-breakpoint
CREATE INDEX "data_import_batches_company_file_hash_idx" ON "data_import_batches" USING btree ("company_id","file_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "data_import_rows_company_batch_key_uidx" ON "data_import_rows" USING btree ("company_id","batch_id","row_key");--> statement-breakpoint
CREATE INDEX "data_import_rows_batch_status_idx" ON "data_import_rows" USING btree ("batch_id","status");
