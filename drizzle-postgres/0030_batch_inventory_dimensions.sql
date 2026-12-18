DROP INDEX "inventory_balances_scope_uidx";--> statement-breakpoint
DROP INDEX "inventory_movements_balance_idx";--> statement-breakpoint
ALTER TABLE "source_documents" ALTER COLUMN "size" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "inventory_balances" ADD COLUMN "batch_number" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD COLUMN "batch_number" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_balances_scope_uidx" ON "inventory_balances" USING btree ("company_id","warehouse_id","product_id","batch_number");--> statement-breakpoint
CREATE INDEX "inventory_movements_balance_idx" ON "inventory_movements" USING btree ("company_id","warehouse_id","product_id","batch_number","business_date");
