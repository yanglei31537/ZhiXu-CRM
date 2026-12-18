CREATE UNIQUE INDEX order_items_source_product_uidx ON order_items(id,order_id,company_id,product_id);
--> statement-breakpoint
CREATE TABLE sales_shipments (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  order_id integer NOT NULL,
  inventory_document_id integer NOT NULL,
  warehouse_id integer NOT NULL,
  business_date date NOT NULL,
  notes text NOT NULL DEFAULT '',
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_shipments_order_company_fk FOREIGN KEY (order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT sales_shipments_inventory_company_fk FOREIGN KEY (inventory_document_id,company_id) REFERENCES inventory_documents(id,company_id),
  CONSTRAINT sales_shipments_warehouse_company_fk FOREIGN KEY (warehouse_id,company_id) REFERENCES warehouses(id,company_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX sales_shipments_document_uidx ON sales_shipments(inventory_document_id);
CREATE UNIQUE INDEX sales_shipments_source_uidx ON sales_shipments(id,order_id,inventory_document_id,company_id);
CREATE INDEX sales_shipments_company_order_idx ON sales_shipments(company_id,order_id,business_date);
--> statement-breakpoint
CREATE TABLE sales_shipment_lines (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  shipment_id integer NOT NULL,
  order_id integer NOT NULL,
  order_item_id integer NOT NULL,
  inventory_document_id integer NOT NULL,
  inventory_document_line_id integer NOT NULL,
  product_id integer NOT NULL,
  quantity numeric(20,6) NOT NULL,
  unit_cost numeric(20,6) NOT NULL,
  batch_number text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_shipment_lines_shipment_source_fk FOREIGN KEY (shipment_id,order_id,inventory_document_id,company_id) REFERENCES sales_shipments(id,order_id,inventory_document_id,company_id),
  CONSTRAINT sales_shipment_lines_order_source_fk FOREIGN KEY (order_item_id,order_id,company_id,product_id) REFERENCES order_items(id,order_id,company_id,product_id),
  CONSTRAINT sales_shipment_lines_inventory_source_fk FOREIGN KEY (inventory_document_line_id,inventory_document_id,company_id,product_id) REFERENCES inventory_document_lines(id,document_id,company_id,product_id),
  CONSTRAINT sales_shipment_lines_quantity_check CHECK (quantity>0),
  CONSTRAINT sales_shipment_lines_cost_check CHECK (unit_cost>=0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX sales_shipment_lines_shipment_order_line_uidx ON sales_shipment_lines(shipment_id,order_item_id);
CREATE UNIQUE INDEX sales_shipment_lines_inventory_line_uidx ON sales_shipment_lines(inventory_document_line_id);
CREATE INDEX sales_shipment_lines_company_order_idx ON sales_shipment_lines(company_id,order_id,order_item_id);
--> statement-breakpoint
CREATE TABLE sales_fulfillment_requests (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  action text NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  order_id integer NOT NULL,
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_fulfillment_requests_order_company_fk FOREIGN KEY (order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT sales_fulfillment_requests_action_check CHECK (action IN ('bind_product','ship')),
  CONSTRAINT sales_fulfillment_requests_response_check CHECK (jsonb_typeof(response_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX sales_fulfillment_requests_scope_uidx ON sales_fulfillment_requests(company_id,request_id);
