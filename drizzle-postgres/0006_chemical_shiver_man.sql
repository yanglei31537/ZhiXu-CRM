DROP INDEX "invoice_requests_invoice_number_uidx";--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "company_id" integer;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "actor_user_id" integer;--> statement-breakpoint
ALTER TABLE "service_configs" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_company_created_idx" ON "audit_logs" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_actor_user_idx" ON "audit_logs" USING btree ("actor_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_requests_invoice_number_uidx" ON "invoice_requests" USING btree ("company_id","invoice_number") WHERE "invoice_requests"."invoice_number" IS NOT NULL;