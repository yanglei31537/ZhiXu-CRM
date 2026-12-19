-- Pin the identity and calculation policy at entry. User values stay in encrypted custom_values.
ALTER TABLE orders ADD COLUMN sales_field_rules jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(sales_field_rules) = 'array');
--> statement-breakpoint
ALTER TABLE order_items ADD COLUMN sales_field_rules jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(sales_field_rules) = 'array');
--> statement-breakpoint
CREATE INDEX orders_field_report_idx ON orders(company_id, order_date, id) WHERE sales_field_rules <> '[]'::jsonb;
--> statement-breakpoint
CREATE INDEX items_field_report_idx ON order_items(company_id, order_id, id) WHERE sales_field_rules <> '[]'::jsonb;
