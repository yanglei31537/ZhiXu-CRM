CREATE TABLE purchase_orders (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  order_number text NOT NULL,
  supplier_id integer NOT NULL,
  warehouse_id integer NOT NULL,
  order_date date NOT NULL,
  expected_date date,
  status text NOT NULL DEFAULT 'draft',
  notes text NOT NULL DEFAULT '',
  cancel_reason text,
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  approved_by_user_id integer REFERENCES users(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_orders_supplier_company_fk FOREIGN KEY (supplier_id,company_id) REFERENCES suppliers(id,company_id),
  CONSTRAINT purchase_orders_warehouse_company_fk FOREIGN KEY (warehouse_id,company_id) REFERENCES warehouses(id,company_id),
  CONSTRAINT purchase_orders_status_check CHECK (status IN ('draft','approved','partial_received','received','cancelled')),
  CONSTRAINT purchase_orders_revision_check CHECK (revision>0),
  CONSTRAINT purchase_orders_expected_date_check CHECK (expected_date IS NULL OR expected_date>=order_date),
  CONSTRAINT purchase_orders_approval_check CHECK (status NOT IN ('approved','partial_received','received') OR (approved_by_user_id IS NOT NULL AND approved_at IS NOT NULL)),
  CONSTRAINT purchase_orders_cancel_check CHECK (status<>'cancelled' OR (cancel_reason IS NOT NULL AND char_length(btrim(cancel_reason)) BETWEEN 4 AND 500))
);
--> statement-breakpoint
CREATE UNIQUE INDEX purchase_orders_identity_company_uidx ON purchase_orders(id,company_id);
CREATE UNIQUE INDEX purchase_orders_company_number_uidx ON purchase_orders(company_id,order_number);
CREATE INDEX purchase_orders_company_date_status_idx ON purchase_orders(company_id,order_date,status);
--> statement-breakpoint
CREATE TABLE purchase_order_lines (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  purchase_order_id integer NOT NULL,
  product_id integer NOT NULL,
  line_number integer NOT NULL,
  product_code text NOT NULL,
  product_name text NOT NULL,
  unit text NOT NULL DEFAULT '',
  quantity numeric(20,6) NOT NULL,
  received_quantity numeric(20,6) NOT NULL DEFAULT 0,
  unit_price numeric(20,6) NOT NULL,
  tax_rate numeric(9,6) NOT NULL,
  amount_excluding_tax numeric(30,2) NOT NULL,
  tax_amount numeric(30,2) NOT NULL,
  amount_including_tax numeric(30,2) NOT NULL,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_order_lines_order_company_fk FOREIGN KEY (purchase_order_id,company_id) REFERENCES purchase_orders(id,company_id),
  CONSTRAINT purchase_order_lines_product_company_fk FOREIGN KEY (product_id,company_id) REFERENCES products(id,company_id),
  CONSTRAINT purchase_order_lines_number_check CHECK (line_number>0),
  CONSTRAINT purchase_order_lines_quantity_check CHECK (quantity>0 AND received_quantity>=0 AND received_quantity<=quantity),
  CONSTRAINT purchase_order_lines_price_check CHECK (unit_price>=0 AND tax_rate>=0 AND tax_rate<=1),
  CONSTRAINT purchase_order_lines_amount_check CHECK (amount_excluding_tax=round(quantity*unit_price,2) AND tax_amount=round(amount_excluding_tax*tax_rate,2) AND amount_including_tax=amount_excluding_tax+tax_amount)
);
--> statement-breakpoint
CREATE UNIQUE INDEX purchase_order_lines_source_uidx ON purchase_order_lines(id,purchase_order_id,company_id,product_id);
CREATE UNIQUE INDEX purchase_order_lines_order_number_uidx ON purchase_order_lines(purchase_order_id,line_number);
CREATE INDEX purchase_order_lines_company_product_idx ON purchase_order_lines(company_id,product_id);
--> statement-breakpoint
CREATE TABLE purchase_receipts (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  purchase_order_id integer NOT NULL,
  inventory_document_id integer NOT NULL,
  business_date date NOT NULL,
  notes text NOT NULL DEFAULT '',
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_receipts_order_company_fk FOREIGN KEY (purchase_order_id,company_id) REFERENCES purchase_orders(id,company_id),
  CONSTRAINT purchase_receipts_inventory_company_fk FOREIGN KEY (inventory_document_id,company_id) REFERENCES inventory_documents(id,company_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX purchase_receipts_document_uidx ON purchase_receipts(inventory_document_id);
CREATE UNIQUE INDEX purchase_receipts_source_uidx ON purchase_receipts(id,purchase_order_id,inventory_document_id,company_id);
CREATE INDEX purchase_receipts_order_idx ON purchase_receipts(company_id,purchase_order_id,business_date);
CREATE UNIQUE INDEX inventory_document_lines_source_product_uidx ON inventory_document_lines(id,document_id,company_id,product_id);
--> statement-breakpoint
CREATE TABLE purchase_receipt_lines (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  receipt_id integer NOT NULL,
  purchase_order_id integer NOT NULL,
  purchase_order_line_id integer NOT NULL,
  inventory_document_id integer NOT NULL,
  inventory_document_line_id integer NOT NULL,
  product_id integer NOT NULL,
  quantity numeric(20,6) NOT NULL,
  quantity_before numeric(20,6) NOT NULL,
  unit_price numeric(20,6) NOT NULL,
  tax_rate numeric(9,6) NOT NULL,
  amount_excluding_tax numeric(30,2) NOT NULL,
  tax_amount numeric(30,2) NOT NULL,
  amount_including_tax numeric(30,2) NOT NULL,
  batch_number text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_receipt_lines_receipt_source_fk FOREIGN KEY (receipt_id,purchase_order_id,inventory_document_id,company_id) REFERENCES purchase_receipts(id,purchase_order_id,inventory_document_id,company_id),
  CONSTRAINT purchase_receipt_lines_order_source_fk FOREIGN KEY (purchase_order_line_id,purchase_order_id,company_id,product_id) REFERENCES purchase_order_lines(id,purchase_order_id,company_id,product_id),
  CONSTRAINT purchase_receipt_lines_inventory_source_fk FOREIGN KEY (inventory_document_line_id,inventory_document_id,company_id,product_id) REFERENCES inventory_document_lines(id,document_id,company_id,product_id),
  CONSTRAINT purchase_receipt_lines_quantity_check CHECK (quantity>0 AND quantity_before>=0),
  CONSTRAINT purchase_receipt_lines_price_check CHECK (unit_price>=0 AND tax_rate>=0 AND tax_rate<=1),
  CONSTRAINT purchase_receipt_lines_amount_check CHECK (
    amount_excluding_tax=round((quantity_before+quantity)*unit_price,2)-round(quantity_before*unit_price,2)
    AND tax_amount=round(round((quantity_before+quantity)*unit_price,2)*tax_rate,2)-round(round(quantity_before*unit_price,2)*tax_rate,2)
    AND amount_including_tax=amount_excluding_tax+tax_amount)
);
--> statement-breakpoint
CREATE UNIQUE INDEX purchase_receipt_lines_receipt_order_line_uidx ON purchase_receipt_lines(receipt_id,purchase_order_line_id);
CREATE UNIQUE INDEX purchase_receipt_lines_inventory_line_uidx ON purchase_receipt_lines(inventory_document_line_id);
CREATE INDEX purchase_receipt_lines_order_idx ON purchase_receipt_lines(company_id,purchase_order_id,purchase_order_line_id);
--> statement-breakpoint
CREATE TABLE purchase_requests (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  action text NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  purchase_order_id integer NOT NULL,
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_requests_order_company_fk FOREIGN KEY (purchase_order_id,company_id) REFERENCES purchase_orders(id,company_id),
  CONSTRAINT purchase_requests_action_check CHECK (action IN ('create','approve','receive','cancel')),
  CONSTRAINT purchase_requests_response_check CHECK (jsonb_typeof(response_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX purchase_requests_scope_uidx ON purchase_requests(company_id,request_id);
