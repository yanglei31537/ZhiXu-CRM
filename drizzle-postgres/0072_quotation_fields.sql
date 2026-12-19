ALTER TABLE sales_quotations ADD COLUMN custom_values_json jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE sales_quotation_lines ADD COLUMN custom_values_json jsonb NOT NULL DEFAULT '{}'::jsonb;
