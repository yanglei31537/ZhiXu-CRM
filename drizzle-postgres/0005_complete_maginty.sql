CREATE UNIQUE INDEX "customers_identity_company_uidx" ON "customers" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_identity_company_uidx" ON "orders" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "source_documents_identity_company_uidx" ON "source_documents" USING btree ("id","company_id");--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_order_company_fk" FOREIGN KEY ("order_id","company_id") REFERENCES "public"."orders"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_company_fk" FOREIGN KEY ("customer_id","company_id") REFERENCES "public"."customers"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_source_document_company_fk" FOREIGN KEY ("source_document_id","company_id") REFERENCES "public"."source_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_source_document_company_fk" FOREIGN KEY ("source_document_id","company_id") REFERENCES "public"."source_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_customer_company_fk" FOREIGN KEY ("customer_id","company_id") REFERENCES "public"."customers"("id","company_id") ON DELETE no action ON UPDATE no action;
