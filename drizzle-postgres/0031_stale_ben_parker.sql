ALTER TABLE "customers" DROP CONSTRAINT "customers_tax_number_canonical_check";--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT "customers_tax_number_format_check";--> statement-breakpoint
DROP INDEX "customers_company_tax_number_uidx";--> statement-breakpoint
ALTER TABLE "customers" ALTER COLUMN "tax_number" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "customers_company_tax_number_uidx" ON "customers" USING btree ("company_id","tax_number") WHERE "customers"."tax_number" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_tax_number_canonical_check" CHECK ("customers"."tax_number" IS NULL OR "customers"."tax_number" = upper(btrim("customers"."tax_number")));--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_tax_number_format_check" CHECK ("customers"."tax_number" IS NULL OR "customers"."tax_number" ~ '^[0-9A-Z]{15,20}$');