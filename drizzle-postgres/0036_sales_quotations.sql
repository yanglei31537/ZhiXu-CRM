CREATE TABLE sales_quotations (
  id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), quote_number text NOT NULL,
  customer_group_id integer NOT NULL, customer_id integer NOT NULL, org_unit_id integer, opportunity_id integer,
  quote_date date NOT NULL, valid_until date NOT NULL, tax_rate numeric(9,6) NOT NULL,
  status text NOT NULL DEFAULT 'draft', revision integer NOT NULL DEFAULT 1, notes text NOT NULL DEFAULT '',
  created_by_user_id integer NOT NULL REFERENCES users(id), approved_by_user_id integer REFERENCES users(id),
  approved_at timestamptz, converted_order_id integer, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_quotations_customer_scope_fk FOREIGN KEY (customer_id,customer_group_id,company_id) REFERENCES customers(id,customer_group_id,company_id),
  CONSTRAINT sales_quotations_org_scope_fk FOREIGN KEY (org_unit_id,customer_id,customer_group_id,company_id) REFERENCES customer_org_units(id,customer_id,customer_group_id,company_id),
  CONSTRAINT sales_quotations_opportunity_company_fk FOREIGN KEY (opportunity_id,company_id) REFERENCES crm_opportunities(id,company_id),
  CONSTRAINT sales_quotations_order_company_fk FOREIGN KEY (converted_order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT sales_quotations_dates_check CHECK (quote_date>='1900-01-01' AND valid_until>=quote_date),
  CONSTRAINT sales_quotations_status_check CHECK (status IN ('draft','submitted','approved','converted','cancelled')),
  CONSTRAINT sales_quotations_revision_check CHECK (revision>0),
  CONSTRAINT sales_quotations_tax_rate_check CHECK (tax_rate>=0 AND tax_rate<=1),
  CONSTRAINT sales_quotations_conversion_check CHECK ((status='converted')=(converted_order_id IS NOT NULL)),
  CONSTRAINT sales_quotations_approval_check CHECK ((approved_by_user_id IS NULL)=(approved_at IS NULL) AND (status NOT IN ('approved','converted') OR approved_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX sales_quotations_identity_company_uidx ON sales_quotations(id,company_id);
CREATE UNIQUE INDEX sales_quotations_identity_tax_uidx ON sales_quotations(id,company_id,tax_rate);
CREATE UNIQUE INDEX sales_quotations_company_number_uidx ON sales_quotations(company_id,quote_number);
CREATE UNIQUE INDEX sales_quotations_converted_order_uidx ON sales_quotations(company_id,converted_order_id) WHERE converted_order_id IS NOT NULL;
CREATE INDEX sales_quotations_company_status_date_idx ON sales_quotations(company_id,status,quote_date);
--> statement-breakpoint
CREATE TABLE sales_quotation_lines (
  id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), quotation_id integer NOT NULL,
  line_number integer NOT NULL, product_id integer NOT NULL, product_code text NOT NULL, product_name text NOT NULL,
  specification text NOT NULL DEFAULT '', unit text NOT NULL, quantity numeric(18,4) NOT NULL,
  unit_price numeric(18,4) NOT NULL, tax_rate numeric(9,6) NOT NULL,
  amount_excluding_tax numeric(18,2) NOT NULL, tax_amount numeric(18,2) NOT NULL, amount_including_tax numeric(18,2) NOT NULL,
  notes text NOT NULL DEFAULT '',
  CONSTRAINT sales_quotation_lines_quote_tax_fk FOREIGN KEY (quotation_id,company_id,tax_rate) REFERENCES sales_quotations(id,company_id,tax_rate),
  CONSTRAINT sales_quotation_lines_product_company_fk FOREIGN KEY (product_id,company_id) REFERENCES products(id,company_id),
  CONSTRAINT sales_quotation_lines_number_check CHECK (line_number>0),
  CONSTRAINT sales_quotation_lines_quantity_check CHECK (quantity>0 AND unit_price>=0),
  CONSTRAINT sales_quotation_lines_amount_check CHECK (amount_including_tax>0 AND amount_including_tax=round(quantity*unit_price,2) AND amount_excluding_tax=round(amount_including_tax/(1+tax_rate),2) AND tax_amount=amount_including_tax-amount_excluding_tax)
);
--> statement-breakpoint
CREATE UNIQUE INDEX sales_quotation_lines_quote_line_uidx ON sales_quotation_lines(quotation_id,line_number);
CREATE INDEX sales_quotation_lines_company_product_idx ON sales_quotation_lines(company_id,product_id);
--> statement-breakpoint
CREATE TABLE sales_quotation_versions (
  id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), quotation_id integer NOT NULL,
  revision integer NOT NULL, action text NOT NULL, reason text NOT NULL, snapshot_json jsonb NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_quotation_versions_quote_company_fk FOREIGN KEY (quotation_id,company_id) REFERENCES sales_quotations(id,company_id),
  CONSTRAINT sales_quotation_versions_snapshot_check CHECK (jsonb_typeof(snapshot_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX sales_quotation_versions_revision_uidx ON sales_quotation_versions(company_id,quotation_id,revision);
--> statement-breakpoint
CREATE TABLE sales_quotation_requests (
  id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), request_id text NOT NULL,
  request_hash text NOT NULL, actor_user_id integer NOT NULL REFERENCES users(id), response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_quotation_requests_response_check CHECK (jsonb_typeof(response_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX sales_quotation_requests_request_uidx ON sales_quotation_requests(company_id,request_id);
--> statement-breakpoint
CREATE TRIGGER sales_quotation_versions_immutable BEFORE UPDATE OR DELETE ON sales_quotation_versions FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER sales_quotation_versions_no_truncate BEFORE TRUNCATE ON sales_quotation_versions FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER sales_quotation_requests_immutable BEFORE UPDATE OR DELETE ON sales_quotation_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER sales_quotation_requests_no_truncate BEFORE TRUNCATE ON sales_quotation_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER sales_quotations_no_delete BEFORE DELETE ON sales_quotations FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_quotation_lines_require_draft() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_id integer; parent_company integer; parent_status text;
BEGIN
  IF TG_OP='DELETE' THEN parent_id=OLD.quotation_id; parent_company=OLD.company_id; ELSE parent_id=NEW.quotation_id; parent_company=NEW.company_id; END IF;
  IF TG_OP='UPDATE' AND (NEW.quotation_id<>OLD.quotation_id OR NEW.company_id<>OLD.company_id) THEN RAISE EXCEPTION 'Quotation line identity cannot change' USING ERRCODE='55000'; END IF;
  SELECT status INTO parent_status FROM sales_quotations WHERE id=parent_id AND company_id=parent_company FOR SHARE;
  IF parent_status IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'Only draft quotation lines can change' USING ERRCODE='55000'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER sales_quotation_lines_draft_only BEFORE INSERT OR UPDATE OR DELETE ON sales_quotation_lines FOR EACH ROW EXECUTE FUNCTION zhixu_quotation_lines_require_draft();
