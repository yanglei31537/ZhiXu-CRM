CREATE TABLE "audit_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"detail_json" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "companies" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"short_name" text,
	"tax_number" text NOT NULL,
	"invoice_address" text,
	"bank_name" text,
	"bank_address" text,
	"bank_account_encrypted" text,
	"bank_routing_number" text,
	"phone" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "companies_tax_number_unique" UNIQUE("tax_number")
);
--> statement-breakpoint
CREATE TABLE "company_members" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"role" text DEFAULT 'admin' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "customer_tax_profiles" (
	"id" serial PRIMARY KEY NOT NULL,
	"customer_id" integer NOT NULL,
	"invoice_address" text,
	"invoice_phone" text,
	"bank_name" text,
	"bank_account_encrypted" text,
	"version" integer DEFAULT 1 NOT NULL,
	"approved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "customers" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"tax_number" text NOT NULL,
	"contact_name" text,
	"contact_phone" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customers_code_unique" UNIQUE("code"),
	CONSTRAINT "customers_tax_number_unique" UNIQUE("tax_number")
);
--> statement-breakpoint
CREATE TABLE "invoice_requests" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"order_id" integer NOT NULL,
	"request_number" text NOT NULL,
	"invoice_type" text NOT NULL,
	"buyer_name" text NOT NULL,
	"buyer_tax_number" text NOT NULL,
	"buyer_address_phone" text NOT NULL,
	"buyer_bank_name" text NOT NULL,
	"buyer_bank_account" text NOT NULL,
	"amount_including_tax" double precision NOT NULL,
	"tax_amount" double precision NOT NULL,
	"notes" text,
	"status" text DEFAULT 'requested' NOT NULL,
	"invoice_number" text,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issued_at" timestamp with time zone,
	CONSTRAINT "invoice_requests_request_number_unique" UNIQUE("request_number")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"order_number" text NOT NULL,
	"customer_id" integer NOT NULL,
	"source_document_id" text,
	"customer_order_number" text,
	"order_date" date NOT NULL,
	"amount_excluding_tax" double precision NOT NULL,
	"tax_amount" double precision NOT NULL,
	"amount_including_tax" double precision NOT NULL,
	"tax_rate" double precision NOT NULL,
	"status" text DEFAULT 'pending_review' NOT NULL,
	"invoice_status" text DEFAULT 'pending' NOT NULL,
	"payment_status" text DEFAULT 'unpaid' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_order_number_unique" UNIQUE("order_number")
);
--> statement-breakpoint
CREATE TABLE "review_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"source_document_id" text NOT NULL,
	"customer_id" integer,
	"risk_count" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"assignee" text,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "service_configs" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"service_type" text DEFAULT 'vision_ai' NOT NULL,
	"name" text NOT NULL,
	"provider" text DEFAULT 'custom' NOT NULL,
	"protocol" text NOT NULL,
	"base_url" text NOT NULL,
	"model" text DEFAULT '' NOT NULL,
	"api_key_encrypted" text DEFAULT '' NOT NULL,
	"enabled" integer DEFAULT 0 NOT NULL,
	"timeout_seconds" integer DEFAULT 60 NOT NULL,
	"max_retries" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'inactive' NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_test_status" text DEFAULT 'not_tested' NOT NULL,
	"last_test_message" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_configs_type_check" CHECK ("service_configs"."service_type" IN ('vision_ai')),
	CONSTRAINT "service_configs_provider_check" CHECK ("service_configs"."provider" IN ('openai','alibaba_bailian','volcengine_ark','custom')),
	CONSTRAINT "service_configs_protocol_check" CHECK ("service_configs"."protocol" IN ('multipart_json','openai_compatible')),
	CONSTRAINT "service_configs_enabled_check" CHECK ("service_configs"."enabled" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE "source_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"object_key" text NOT NULL,
	"original_name" text NOT NULL,
	"content_type" text NOT NULL,
	"size" integer NOT NULL,
	"status" text DEFAULT 'uploaded' NOT NULL,
	"extraction_json" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "system_settings" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"timezone" text DEFAULT 'Asia/Shanghai' NOT NULL,
	"currency" text DEFAULT 'CNY' NOT NULL,
	"review_threshold" double precision DEFAULT 0.8 NOT NULL,
	"auto_customer_match" integer DEFAULT 1 NOT NULL,
	"duplicate_order_check" integer DEFAULT 1 NOT NULL,
	"email_notifications" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "system_settings_company_id_unique" UNIQUE("company_id"),
	CONSTRAINT "system_settings_auto_match_check" CHECK ("system_settings"."auto_customer_match" IN (0, 1)),
	CONSTRAINT "system_settings_duplicate_check" CHECK ("system_settings"."duplicate_order_check" IN (0, 1)),
	CONSTRAINT "system_settings_email_check" CHECK ("system_settings"."email_notifications" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"display_name" text NOT NULL,
	"email" text,
	"phone" text,
	"role" text DEFAULT 'admin' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username")
);
--> statement-breakpoint
ALTER TABLE "company_members" ADD CONSTRAINT "company_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_members" ADD CONSTRAINT "company_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tax_profiles" ADD CONSTRAINT "customer_tax_profiles_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_source_document_id_source_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."source_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_source_document_id_source_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."source_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_configs" ADD CONSTRAINT "service_configs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_documents" ADD CONSTRAINT "source_documents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_settings" ADD CONSTRAINT "system_settings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_entity_idx" ON "audit_logs" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "company_members_company_user_uidx" ON "company_members" USING btree ("company_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_tax_profiles_customer_uidx" ON "customer_tax_profiles" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "customers_company_idx" ON "customers" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "invoice_requests_company_status_idx" ON "invoice_requests" USING btree ("company_id","status");--> statement-breakpoint
CREATE INDEX "invoice_requests_order_idx" ON "invoice_requests" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_requests_invoice_number_uidx" ON "invoice_requests" USING btree ("invoice_number") WHERE "invoice_requests"."invoice_number" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_requests_active_order_uidx" ON "invoice_requests" USING btree ("order_id") WHERE "invoice_requests"."status" IN ('requested','issued');--> statement-breakpoint
CREATE INDEX "orders_customer_idx" ON "orders" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "orders_date_idx" ON "orders" USING btree ("order_date");--> statement-breakpoint
CREATE INDEX "orders_company_idx" ON "orders" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "review_status_idx" ON "review_tasks" USING btree ("status");--> statement-breakpoint
CREATE INDEX "service_configs_company_type_idx" ON "service_configs" USING btree ("company_id","service_type");--> statement-breakpoint
CREATE UNIQUE INDEX "service_configs_one_enabled_type_uidx" ON "service_configs" USING btree ("company_id","service_type") WHERE "service_configs"."enabled" = 1;--> statement-breakpoint
CREATE INDEX "documents_company_idx" ON "source_documents" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_uidx" ON "users" USING btree ("email") WHERE "users"."email" IS NOT NULL;