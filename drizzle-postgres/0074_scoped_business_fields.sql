ALTER TABLE custom_field_definitions DROP CONSTRAINT custom_field_definitions_entity_type_check;
--> statement-breakpoint
ALTER TABLE custom_field_definitions ADD CONSTRAINT custom_field_definitions_entity_type_check
  CHECK (entity_type IN ('customer_group','customer','customer_org_unit','order','order_item','product_category','product_brand','supplier','product','company_department','employee','warehouse','inventory_document','inventory_document_line','warehouse_location','quotation','quotation_item','contact','opportunity','activity','purchase_order','purchase_receipt','production_bom','production_work','transfer','opening','cash_account','settlement_bill','settlement_payment','shipment','reservation','sales_return','purchase_return','invoice_request','migration_project','intake_review'));
--> statement-breakpoint
CREATE TABLE business_field_values (
  company_id integer NOT NULL REFERENCES companies(id),
  entity_type text NOT NULL,
  record_id text NOT NULL CHECK(length(record_id) BETWEEN 1 AND 128),
  values_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,entity_type,record_id)
);
