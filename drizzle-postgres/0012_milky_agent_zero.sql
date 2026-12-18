CREATE TABLE "invoice_reconciliations" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"order_id" integer NOT NULL,
	"original_invoice_request_id" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"correction_audit_id" integer NOT NULL,
	"correction_reason" text NOT NULL,
	"resolution_type" text,
	"old_invoice_number" text NOT NULL,
	"new_invoice_number" text,
	"resolved_by_user_id" integer,
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_reconciliations_status_check" CHECK ("invoice_reconciliations"."status" IN ('pending','resolved')),
	CONSTRAINT "invoice_reconciliations_resolution_type_check" CHECK ("invoice_reconciliations"."resolution_type" IS NULL OR "invoice_reconciliations"."resolution_type" IN ('red_and_reissued','red_only','no_invoice_change')),
	CONSTRAINT "invoice_reconciliations_reason_length_check" CHECK (char_length(btrim("invoice_reconciliations"."correction_reason")) BETWEEN 4 AND 500),
	CONSTRAINT "invoice_reconciliations_old_invoice_number_check" CHECK (char_length(btrim("invoice_reconciliations"."old_invoice_number")) BETWEEN 1 AND 100),
	CONSTRAINT "invoice_reconciliations_resolution_state_check" CHECK ((
    "invoice_reconciliations"."status" = 'pending'
    AND "invoice_reconciliations"."resolution_type" IS NULL
    AND "invoice_reconciliations"."resolved_by_user_id" IS NULL
    AND "invoice_reconciliations"."resolved_by" IS NULL
    AND "invoice_reconciliations"."resolved_at" IS NULL
    AND "invoice_reconciliations"."resolution_note" IS NULL
    AND "invoice_reconciliations"."new_invoice_number" IS NULL
  ) OR (
    "invoice_reconciliations"."status" = 'resolved'
    AND "invoice_reconciliations"."resolution_type" IS NOT NULL
    AND "invoice_reconciliations"."resolved_by_user_id" IS NOT NULL
    AND "invoice_reconciliations"."resolved_by" IS NOT NULL
    AND "invoice_reconciliations"."resolved_at" IS NOT NULL
    AND char_length(btrim("invoice_reconciliations"."resolution_note")) BETWEEN 4 AND 500
    AND (
      ("invoice_reconciliations"."resolution_type" = 'red_only' AND "invoice_reconciliations"."new_invoice_number" IS NULL)
      OR ("invoice_reconciliations"."resolution_type" IN ('red_and_reissued','no_invoice_change') AND char_length(btrim("invoice_reconciliations"."new_invoice_number")) BETWEEN 1 AND 100)
    )
  ))
);
--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_original_invoice_request_id_invoice_requests_id_fk" FOREIGN KEY ("original_invoice_request_id") REFERENCES "public"."invoice_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_correction_audit_id_audit_logs_id_fk" FOREIGN KEY ("correction_audit_id") REFERENCES "public"."audit_logs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_resolved_by_user_id_users_id_fk" FOREIGN KEY ("resolved_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_order_company_fk" FOREIGN KEY ("order_id","company_id") REFERENCES "public"."orders"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_request_company_fk" FOREIGN KEY ("original_invoice_request_id","company_id") REFERENCES "public"."invoice_requests"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_reconciliations_company_status_idx" ON "invoice_reconciliations" USING btree ("company_id","status","created_at");--> statement-breakpoint
CREATE INDEX "invoice_reconciliations_order_idx" ON "invoice_reconciliations" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_reconciliations_identity_company_uidx" ON "invoice_reconciliations" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_reconciliations_correction_audit_uidx" ON "invoice_reconciliations" USING btree ("correction_audit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_reconciliations_pending_order_uidx" ON "invoice_reconciliations" USING btree ("company_id","order_id") WHERE "invoice_reconciliations"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_reconciliations_new_invoice_number_uidx" ON "invoice_reconciliations" USING btree ("company_id","new_invoice_number") WHERE "invoice_reconciliations"."status" = 'resolved' AND "invoice_reconciliations"."resolution_type" = 'red_and_reissued' AND "invoice_reconciliations"."new_invoice_number" IS NOT NULL;