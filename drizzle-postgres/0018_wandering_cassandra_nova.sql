CREATE TABLE "email_delivery_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"email_config_id" integer NOT NULL,
	"invoice_request_id" integer,
	"actor_user_id" integer NOT NULL,
	"purpose" text NOT NULL,
	"recipient_email" text NOT NULL,
	"subject" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"config_revision" integer NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"message_id" text,
	"error_code" text,
	"error_message_safe" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_delivery_logs_purpose_check" CHECK ("email_delivery_logs"."purpose" IN ('test','invoice')),
	CONSTRAINT "email_delivery_logs_purpose_invoice_check" CHECK (("email_delivery_logs"."purpose" = 'test' AND "email_delivery_logs"."invoice_request_id" IS NULL) OR ("email_delivery_logs"."purpose" = 'invoice' AND "email_delivery_logs"."invoice_request_id" IS NOT NULL)),
	CONSTRAINT "email_delivery_logs_status_check" CHECK ("email_delivery_logs"."status" IN ('sending','sent','failed','unknown'))
);
--> statement-breakpoint
CREATE TABLE "email_service_configs" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"name" text DEFAULT '公司邮件服务' NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 587 NOT NULL,
	"security" text DEFAULT 'starttls' NOT NULL,
	"auth_mode" text DEFAULT 'password' NOT NULL,
	"username" text DEFAULT '' NOT NULL,
	"password_encrypted" text DEFAULT '' NOT NULL,
	"from_name" text NOT NULL,
	"from_email" text NOT NULL,
	"reply_to" text DEFAULT '' NOT NULL,
	"enabled" integer DEFAULT 0 NOT NULL,
	"timeout_seconds" integer DEFAULT 30 NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_test_status" text DEFAULT 'not_tested' NOT NULL,
	"last_test_message" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_service_configs_company_id_unique" UNIQUE("company_id"),
	CONSTRAINT "email_service_configs_security_check" CHECK ("email_service_configs"."security" IN ('tls','starttls')),
	CONSTRAINT "email_service_configs_auth_mode_check" CHECK ("email_service_configs"."auth_mode" IN ('none','password')),
	CONSTRAINT "email_service_configs_enabled_check" CHECK ("email_service_configs"."enabled" IN (0, 1)),
	CONSTRAINT "email_service_configs_port_check" CHECK ("email_service_configs"."port" BETWEEN 1 AND 65535),
	CONSTRAINT "email_service_configs_timeout_check" CHECK ("email_service_configs"."timeout_seconds" BETWEEN 5 AND 60),
	CONSTRAINT "email_service_configs_test_status_check" CHECK ("email_service_configs"."last_test_status" IN ('not_tested','success','failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "email_service_configs_identity_company_uidx" ON "email_service_configs" USING btree ("id","company_id");--> statement-breakpoint
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_email_config_id_email_service_configs_id_fk" FOREIGN KEY ("email_config_id") REFERENCES "public"."email_service_configs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_invoice_request_id_invoice_requests_id_fk" FOREIGN KEY ("invoice_request_id") REFERENCES "public"."invoice_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_config_company_fk" FOREIGN KEY ("email_config_id","company_id") REFERENCES "public"."email_service_configs"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_invoice_company_fk" FOREIGN KEY ("invoice_request_id","company_id") REFERENCES "public"."invoice_requests"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_service_configs" ADD CONSTRAINT "email_service_configs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_delivery_logs_company_created_idx" ON "email_delivery_logs" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE INDEX "email_delivery_logs_invoice_created_idx" ON "email_delivery_logs" USING btree ("invoice_request_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_delivery_logs_company_idempotency_uidx" ON "email_delivery_logs" USING btree ("company_id","idempotency_key");--> statement-breakpoint
CREATE OR REPLACE FUNCTION "system_management_email_delivery_lifecycle"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	IF TG_OP = 'DELETE' THEN
		RAISE EXCEPTION 'table % is traceable and cannot be deleted from', TG_TABLE_NAME USING ERRCODE = '55000';
	END IF;
	IF OLD.status <> 'sending' OR NEW.status NOT IN ('sent','failed','unknown') THEN
		RAISE EXCEPTION 'email delivery can only leave sending once' USING ERRCODE = '55000';
	END IF;
	IF NEW.id <> OLD.id
		OR NEW.company_id <> OLD.company_id
		OR NEW.email_config_id <> OLD.email_config_id
		OR NEW.invoice_request_id IS DISTINCT FROM OLD.invoice_request_id
		OR NEW.actor_user_id <> OLD.actor_user_id
		OR NEW.purpose <> OLD.purpose
		OR NEW.recipient_email <> OLD.recipient_email
		OR NEW.subject <> OLD.subject
		OR NEW.idempotency_key <> OLD.idempotency_key
		OR NEW.config_revision <> OLD.config_revision
		OR NEW.created_at <> OLD.created_at THEN
		RAISE EXCEPTION 'immutable email delivery fields cannot be changed' USING ERRCODE = '55000';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "email_delivery_logs_lifecycle_guard"
BEFORE UPDATE OR DELETE ON "email_delivery_logs"
FOR EACH ROW EXECUTE FUNCTION "system_management_email_delivery_lifecycle"();--> statement-breakpoint
CREATE TRIGGER "email_delivery_logs_reject_truncate"
BEFORE TRUNCATE ON "email_delivery_logs"
FOR EACH STATEMENT EXECUTE FUNCTION "system_management_reject_append_only_mutation"();
