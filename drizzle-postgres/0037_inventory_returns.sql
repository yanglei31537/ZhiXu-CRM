CREATE UNIQUE INDEX sales_shipments_order_company_uidx ON sales_shipments(id,order_id,company_id);
CREATE UNIQUE INDEX purchase_receipts_order_company_uidx ON purchase_receipts(id,purchase_order_id,company_id);
CREATE UNIQUE INDEX sales_shipment_lines_return_source_uidx ON sales_shipment_lines(id,shipment_id,company_id,product_id);
CREATE UNIQUE INDEX purchase_receipt_lines_return_source_uidx ON purchase_receipt_lines(id,receipt_id,company_id,product_id);
--> statement-breakpoint
CREATE TABLE inventory_returns (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  return_number text NOT NULL,
  kind text NOT NULL,
  source_type text NOT NULL,
  sales_shipment_id integer,
  purchase_receipt_id integer,
  order_id integer,
  purchase_order_id integer,
  inventory_document_id integer NOT NULL,
  warehouse_id integer NOT NULL,
  source_number text NOT NULL,
  party_name text NOT NULL,
  business_date date NOT NULL,
  reason text NOT NULL,
  amount_excluding_tax numeric(30,2) NOT NULL DEFAULT 0,
  tax_amount numeric(30,2) NOT NULL DEFAULT 0,
  amount_including_tax numeric(30,2) NOT NULL DEFAULT 0,
  stock_cost_amount numeric(30,2) NOT NULL DEFAULT 0,
  financial_status text NOT NULL DEFAULT 'pending_financial_processing',
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_returns_sales_source_fk FOREIGN KEY (sales_shipment_id,order_id,company_id) REFERENCES sales_shipments(id,order_id,company_id),
  CONSTRAINT inventory_returns_purchase_source_fk FOREIGN KEY (purchase_receipt_id,purchase_order_id,company_id) REFERENCES purchase_receipts(id,purchase_order_id,company_id),
  CONSTRAINT inventory_returns_document_company_fk FOREIGN KEY (inventory_document_id,company_id) REFERENCES inventory_documents(id,company_id),
  CONSTRAINT inventory_returns_warehouse_company_fk FOREIGN KEY (warehouse_id,company_id) REFERENCES warehouses(id,company_id),
  CONSTRAINT inventory_returns_source_check CHECK (
    (kind='sales_return' AND source_type='sales_shipment' AND sales_shipment_id IS NOT NULL AND order_id IS NOT NULL AND purchase_receipt_id IS NULL AND purchase_order_id IS NULL)
    OR (kind='purchase_return' AND source_type='purchase_receipt' AND purchase_receipt_id IS NOT NULL AND purchase_order_id IS NOT NULL AND sales_shipment_id IS NULL AND order_id IS NULL)),
  CONSTRAINT inventory_returns_reason_check CHECK (char_length(btrim(reason)) BETWEEN 4 AND 500),
  CONSTRAINT inventory_returns_amount_check CHECK (amount_excluding_tax>=0 AND tax_amount>=0 AND amount_including_tax=amount_excluding_tax+tax_amount AND stock_cost_amount>=0),
  CONSTRAINT inventory_returns_financial_check CHECK (financial_status IN ('pending_financial_processing','processed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_returns_identity_company_uidx ON inventory_returns(id,company_id);
CREATE UNIQUE INDEX inventory_returns_company_number_uidx ON inventory_returns(company_id,return_number);
CREATE UNIQUE INDEX inventory_returns_document_uidx ON inventory_returns(inventory_document_id);
CREATE UNIQUE INDEX inventory_returns_sales_source_uidx ON inventory_returns(id,sales_shipment_id,company_id);
CREATE UNIQUE INDEX inventory_returns_purchase_source_uidx ON inventory_returns(id,purchase_receipt_id,company_id);
CREATE UNIQUE INDEX inventory_returns_inventory_source_uidx ON inventory_returns(id,inventory_document_id,company_id);
CREATE INDEX inventory_returns_company_date_idx ON inventory_returns(company_id,kind,business_date);
CREATE INDEX inventory_returns_order_idx ON inventory_returns(company_id,order_id);
CREATE INDEX inventory_returns_receipt_idx ON inventory_returns(company_id,purchase_receipt_id);
--> statement-breakpoint
CREATE TABLE inventory_return_lines (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  return_id integer NOT NULL,
  kind text NOT NULL,
  sales_shipment_id integer,
  purchase_receipt_id integer,
  sales_shipment_line_id integer,
  purchase_receipt_line_id integer,
  inventory_document_id integer NOT NULL,
  inventory_document_line_id integer NOT NULL,
  product_id integer NOT NULL,
  product_code text NOT NULL,
  product_name text NOT NULL,
  unit text NOT NULL,
  batch_number text NOT NULL,
  quantity numeric(20,6) NOT NULL,
  source_quantity numeric(20,6) NOT NULL,
  returned_quantity_before numeric(20,6) NOT NULL,
  source_amount_excluding_tax numeric(30,2) NOT NULL,
  source_tax_amount numeric(30,2) NOT NULL,
  unit_cost numeric(20,6) NOT NULL,
  original_unit_cost numeric(20,6) NOT NULL,
  amount_excluding_tax numeric(30,2) NOT NULL,
  tax_amount numeric(30,2) NOT NULL,
  amount_including_tax numeric(30,2) NOT NULL,
  stock_cost_amount numeric(30,2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_return_lines_header_company_fk FOREIGN KEY (return_id,company_id) REFERENCES inventory_returns(id,company_id),
  CONSTRAINT inventory_return_lines_sales_header_fk FOREIGN KEY (return_id,sales_shipment_id,company_id) REFERENCES inventory_returns(id,sales_shipment_id,company_id),
  CONSTRAINT inventory_return_lines_purchase_header_fk FOREIGN KEY (return_id,purchase_receipt_id,company_id) REFERENCES inventory_returns(id,purchase_receipt_id,company_id),
  CONSTRAINT inventory_return_lines_sales_source_fk FOREIGN KEY (sales_shipment_line_id,sales_shipment_id,company_id,product_id) REFERENCES sales_shipment_lines(id,shipment_id,company_id,product_id),
  CONSTRAINT inventory_return_lines_purchase_source_fk FOREIGN KEY (purchase_receipt_line_id,purchase_receipt_id,company_id,product_id) REFERENCES purchase_receipt_lines(id,receipt_id,company_id,product_id),
  CONSTRAINT inventory_return_lines_inventory_header_fk FOREIGN KEY (return_id,inventory_document_id,company_id) REFERENCES inventory_returns(id,inventory_document_id,company_id),
  CONSTRAINT inventory_return_lines_inventory_source_fk FOREIGN KEY (inventory_document_line_id,inventory_document_id,company_id,product_id) REFERENCES inventory_document_lines(id,document_id,company_id,product_id),
  CONSTRAINT inventory_return_lines_kind_check CHECK (
    (kind='sales_return' AND sales_shipment_id IS NOT NULL AND sales_shipment_line_id IS NOT NULL AND purchase_receipt_id IS NULL AND purchase_receipt_line_id IS NULL)
    OR (kind='purchase_return' AND purchase_receipt_id IS NOT NULL AND purchase_receipt_line_id IS NOT NULL AND sales_shipment_id IS NULL AND sales_shipment_line_id IS NULL)),
  CONSTRAINT inventory_return_lines_quantity_check CHECK (quantity>0 AND source_quantity>0 AND returned_quantity_before>=0 AND returned_quantity_before+quantity<=source_quantity),
  CONSTRAINT inventory_return_lines_cost_check CHECK (unit_cost>=0 AND original_unit_cost>=0 AND stock_cost_amount=ROUND(quantity*unit_cost,2)),
  CONSTRAINT inventory_return_lines_amount_check CHECK (
    source_amount_excluding_tax>=0 AND source_tax_amount>=0
    AND amount_excluding_tax=ROUND((returned_quantity_before+quantity)/source_quantity*source_amount_excluding_tax,2)-ROUND(returned_quantity_before/source_quantity*source_amount_excluding_tax,2)
    AND tax_amount=ROUND((returned_quantity_before+quantity)/source_quantity*source_tax_amount,2)-ROUND(returned_quantity_before/source_quantity*source_tax_amount,2)
    AND amount_including_tax=amount_excluding_tax+tax_amount)
);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_return_lines_inventory_line_uidx ON inventory_return_lines(inventory_document_line_id);
CREATE UNIQUE INDEX inventory_return_lines_sales_line_uidx ON inventory_return_lines(return_id,sales_shipment_line_id) WHERE sales_shipment_line_id IS NOT NULL;
CREATE UNIQUE INDEX inventory_return_lines_purchase_line_uidx ON inventory_return_lines(return_id,purchase_receipt_line_id) WHERE purchase_receipt_line_id IS NOT NULL;
CREATE INDEX inventory_return_lines_sales_source_idx ON inventory_return_lines(company_id,sales_shipment_line_id);
CREATE INDEX inventory_return_lines_purchase_source_idx ON inventory_return_lines(company_id,purchase_receipt_line_id);
--> statement-breakpoint
CREATE TABLE inventory_return_requests (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  return_id integer NOT NULL,
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_return_requests_return_company_fk FOREIGN KEY (return_id,company_id) REFERENCES inventory_returns(id,company_id),
  CONSTRAINT inventory_return_requests_response_check CHECK (jsonb_typeof(response_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_return_requests_scope_uidx ON inventory_return_requests(company_id,request_id);
CREATE TRIGGER inventory_return_lines_append_only BEFORE UPDATE OR DELETE ON inventory_return_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_return_lines_reject_truncate BEFORE TRUNCATE ON inventory_return_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_inventory_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.financial_status='processed' THEN RAISE EXCEPTION 'posted inventory return is immutable' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER inventory_returns_lifecycle_guard BEFORE UPDATE OR DELETE ON inventory_returns FOR EACH ROW EXECUTE FUNCTION zhixu_guard_inventory_return();
CREATE TRIGGER inventory_returns_reject_truncate BEFORE TRUNCATE ON inventory_returns FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
