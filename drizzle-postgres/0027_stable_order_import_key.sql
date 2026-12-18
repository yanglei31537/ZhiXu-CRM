DROP INDEX "orders_company_customer_order_number_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "orders_company_customer_order_number_uidx" ON "orders" USING btree ("company_id","customer_id","customer_order_number",coalesce("org_unit_id", 0),"order_date","tax_rate") WHERE "orders"."customer_order_number" IS NOT NULL AND btrim("orders"."customer_order_number") <> '';
