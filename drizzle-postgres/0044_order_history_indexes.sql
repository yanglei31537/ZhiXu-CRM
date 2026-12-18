-- History pages always constrain company and sort by business date, then ID.
-- Separate equality prefixes serve frequent customer and status tabs without
-- loading/sorting the tenant's whole history. Existing single-column and
-- uniqueness indexes are retained for other callers and integrity guards.
CREATE INDEX orders_company_date_id_idx ON orders(company_id,order_date DESC,id DESC);
--> statement-breakpoint
CREATE INDEX orders_company_customer_date_id_idx ON orders(company_id,customer_id,order_date DESC,id DESC);
--> statement-breakpoint
CREATE INDEX orders_company_status_date_id_idx ON orders(company_id,status,order_date DESC,id DESC);
