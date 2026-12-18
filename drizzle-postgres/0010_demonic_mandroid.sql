CREATE TABLE "invoice_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"invoice_request_id" integer NOT NULL,
	"provider_config_id" integer NOT NULL,
	"provider" text NOT NULL,
	"config_revision" integer NOT NULL,
	"base_url" text DEFAULT '' NOT NULL,
	"submit_path" text DEFAULT '' NOT NULL,
	"status_path_template" text DEFAULT '' NOT NULL,
	"auth_type" text DEFAULT 'none' NOT NULL,
	"auth_header_name" text DEFAULT 'X-API-Key' NOT NULL,
	"timeout_seconds" integer DEFAULT 30 NOT NULL,
	"credential_encrypted" text DEFAULT '' NOT NULL,
	"signing_secret_encrypted" text DEFAULT '' NOT NULL,
	"idempotency_key" text NOT NULL,
	"provider_request_id" text,
	"provider_invoice_number" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_http_status" integer,
	"last_error_safe" text DEFAULT '' NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_deliveries_invoice_request_id_unique" UNIQUE("invoice_request_id"),
	CONSTRAINT "invoice_deliveries_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "invoice_deliveries_provider_check" CHECK ("invoice_deliveries"."provider" IN ('mock','generic_http')),
	CONSTRAINT "invoice_deliveries_status_check" CHECK ("invoice_deliveries"."status" IN ('pending','sending','submitted','processing','issued','failed','cancelled','reconciliation_required')),
	CONSTRAINT "invoice_deliveries_attempt_count_check" CHECK ("invoice_deliveries"."attempt_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "invoice_delivery_attempts" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"delivery_id" integer NOT NULL,
	"invoice_request_id" integer NOT NULL,
	"operation" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"outcome" text NOT NULL,
	"http_status" integer,
	"provider_request_id" text,
	"provider_status" text,
	"error_code" text,
	"error_message_safe" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_delivery_attempts_operation_check" CHECK ("invoice_delivery_attempts"."operation" IN ('submit','retry','sync')),
	CONSTRAINT "invoice_delivery_attempts_outcome_check" CHECK ("invoice_delivery_attempts"."outcome" IN ('success','failed')),
	CONSTRAINT "invoice_delivery_attempts_attempt_number_check" CHECK ("invoice_delivery_attempts"."attempt_number" > 0)
);
--> statement-breakpoint
CREATE TABLE "invoice_provider_configs" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"name" text DEFAULT '人工开票' NOT NULL,
	"provider" text DEFAULT 'manual' NOT NULL,
	"base_url" text DEFAULT '' NOT NULL,
	"submit_path" text DEFAULT '/api/invoices' NOT NULL,
	"status_path_template" text DEFAULT '/api/invoices/{externalRequestId}' NOT NULL,
	"test_path" text DEFAULT '/health' NOT NULL,
	"auth_type" text DEFAULT 'none' NOT NULL,
	"auth_header_name" text DEFAULT 'X-API-Key' NOT NULL,
	"credential_encrypted" text DEFAULT '' NOT NULL,
	"signing_secret_encrypted" text DEFAULT '' NOT NULL,
	"enabled" integer DEFAULT 0 NOT NULL,
	"timeout_seconds" integer DEFAULT 30 NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_test_status" text DEFAULT 'not_tested' NOT NULL,
	"last_test_message" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_provider_configs_company_id_unique" UNIQUE("company_id"),
	CONSTRAINT "invoice_provider_configs_provider_check" CHECK ("invoice_provider_configs"."provider" IN ('manual','mock','generic_http')),
	CONSTRAINT "invoice_provider_configs_auth_type_check" CHECK ("invoice_provider_configs"."auth_type" IN ('none','bearer','api_key_header','basic')),
	CONSTRAINT "invoice_provider_configs_enabled_check" CHECK ("invoice_provider_configs"."enabled" IN (0, 1)),
	CONSTRAINT "invoice_provider_configs_test_status_check" CHECK ("invoice_provider_configs"."last_test_status" IN ('not_tested','success','failed')),
	CONSTRAINT "invoice_provider_configs_timeout_check" CHECK ("invoice_provider_configs"."timeout_seconds" BETWEEN 5 AND 120)
);
--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD COLUMN "items_json" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_provider_configs_identity_company_uidx" ON "invoice_provider_configs" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_requests_identity_company_uidx" ON "invoice_requests" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_deliveries_identity_company_uidx" ON "invoice_deliveries" USING btree ("id","company_id");--> statement-breakpoint
ALTER TABLE "invoice_deliveries" ADD CONSTRAINT "invoice_deliveries_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_deliveries" ADD CONSTRAINT "invoice_deliveries_invoice_request_id_invoice_requests_id_fk" FOREIGN KEY ("invoice_request_id") REFERENCES "public"."invoice_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_deliveries" ADD CONSTRAINT "invoice_deliveries_provider_config_id_invoice_provider_configs_id_fk" FOREIGN KEY ("provider_config_id") REFERENCES "public"."invoice_provider_configs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_deliveries" ADD CONSTRAINT "invoice_deliveries_request_company_fk" FOREIGN KEY ("invoice_request_id","company_id") REFERENCES "public"."invoice_requests"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_deliveries" ADD CONSTRAINT "invoice_deliveries_config_company_fk" FOREIGN KEY ("provider_config_id","company_id") REFERENCES "public"."invoice_provider_configs"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery_attempts" ADD CONSTRAINT "invoice_delivery_attempts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery_attempts" ADD CONSTRAINT "invoice_delivery_attempts_delivery_id_invoice_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."invoice_deliveries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery_attempts" ADD CONSTRAINT "invoice_delivery_attempts_invoice_request_id_invoice_requests_id_fk" FOREIGN KEY ("invoice_request_id") REFERENCES "public"."invoice_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery_attempts" ADD CONSTRAINT "invoice_delivery_attempts_delivery_company_fk" FOREIGN KEY ("delivery_id","company_id") REFERENCES "public"."invoice_deliveries"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery_attempts" ADD CONSTRAINT "invoice_delivery_attempts_request_company_fk" FOREIGN KEY ("invoice_request_id","company_id") REFERENCES "public"."invoice_requests"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_provider_configs" ADD CONSTRAINT "invoice_provider_configs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_deliveries_company_status_idx" ON "invoice_deliveries" USING btree ("company_id","status");--> statement-breakpoint
CREATE INDEX "invoice_delivery_attempts_delivery_idx" ON "invoice_delivery_attempts" USING btree ("delivery_id","created_at");--> statement-breakpoint
CREATE INDEX "invoice_delivery_attempts_company_created_idx" ON "invoice_delivery_attempts" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_delivery_attempts_delivery_number_uidx" ON "invoice_delivery_attempts" USING btree ("delivery_id","attempt_number");--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_status_check" CHECK ("invoice_requests"."status" IN ('requested','issued','rejected','cancelled'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "system_management_reject_append_only_mutation"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_logs_append_only"
BEFORE UPDATE OR DELETE ON "audit_logs"
FOR EACH ROW EXECUTE FUNCTION "system_management_reject_append_only_mutation"();
--> statement-breakpoint
CREATE TRIGGER "invoice_delivery_attempts_append_only"
BEFORE UPDATE OR DELETE ON "invoice_delivery_attempts"
FOR EACH ROW EXECUTE FUNCTION "system_management_reject_append_only_mutation"();
