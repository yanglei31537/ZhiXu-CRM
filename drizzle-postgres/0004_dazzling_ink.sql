-- Business identifiers belong to a company, not to the whole installation.
-- Both constraint names are handled because runtime-created PostgreSQL tables
-- used PostgreSQL's *_key name while the original Drizzle migration used
-- Drizzle's *_unique name.
ALTER TABLE "customers" DROP CONSTRAINT IF EXISTS "customers_code_unique";--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT IF EXISTS "customers_code_key";--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT IF EXISTS "customers_tax_number_unique";--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT IF EXISTS "customers_tax_number_key";--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_order_number_unique";--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_order_number_key";--> statement-breakpoint
DROP INDEX IF EXISTS "customers_code_unique";--> statement-breakpoint
DROP INDEX IF EXISTS "customers_tax_number_unique";--> statement-breakpoint
DROP INDEX IF EXISTS "orders_order_number_unique";--> statement-breakpoint

-- Refuse to guess which pre-existing duplicate order is authoritative. The
-- migration stays atomic and reports a useful error so an operator can resolve
-- the data before retrying it.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "orders"
    WHERE "customer_order_number" IS NOT NULL AND btrim("customer_order_number") <> ''
    GROUP BY "company_id", "customer_order_number"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'tenant migration blocked: duplicate customer_order_number exists within a company';
  END IF;
END
$$;--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "customers_company_code_uidx"
  ON "customers" USING btree ("company_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "customers_company_tax_number_uidx"
  ON "customers" USING btree ("company_id","tax_number");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "orders_company_order_number_uidx"
  ON "orders" USING btree ("company_id","order_number");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "orders_company_customer_order_number_uidx"
  ON "orders" USING btree ("company_id","customer_order_number")
  WHERE "orders"."customer_order_number" IS NOT NULL AND btrim("orders"."customer_order_number") <> '';
