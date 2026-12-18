-- Historical imports are not new sales instructions. Existing orders are left unchanged.
ALTER TABLE orders ADD COLUMN migration_mode text NOT NULL DEFAULT 'live';
ALTER TABLE orders ADD CONSTRAINT orders_migration_mode_check CHECK (migration_mode IN ('live','archive_only','opening_outstanding'));
--> statement-breakpoint
CREATE TABLE order_opening_balances (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  order_id integer NOT NULL,
  bill_id integer NOT NULL,
  cutoff_date date NOT NULL,
  outstanding_amount numeric(20,2) NOT NULL CHECK (outstanding_amount > 0),
  original_payment_status text NOT NULL,
  source_reference text NOT NULL CHECK (char_length(btrim(source_reference)) BETWEEN 1 AND 200),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 4 AND 500),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','void')),
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  voided_by_user_id integer REFERENCES users(id),
  voided_at timestamptz,
  void_reason text,
  CONSTRAINT order_opening_order_company_fk FOREIGN KEY(order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT order_opening_bill_company_fk FOREIGN KEY(bill_id,company_id) REFERENCES settlement_bills(id,company_id),
  CONSTRAINT order_opening_void_check CHECK ((status='active' AND voided_at IS NULL AND voided_by_user_id IS NULL AND void_reason IS NULL)
    OR (status='void' AND voided_at IS NOT NULL AND voided_by_user_id IS NOT NULL AND char_length(btrim(void_reason)) BETWEEN 4 AND 500))
);
CREATE UNIQUE INDEX order_opening_active_order_uidx ON order_opening_balances(company_id,order_id) WHERE status='active';
CREATE UNIQUE INDEX order_opening_bill_uidx ON order_opening_balances(company_id,bill_id);
CREATE INDEX order_opening_history_idx ON order_opening_balances(company_id,order_id,id);
--> statement-breakpoint
CREATE TABLE order_opening_requests (
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(company_id,request_id)
);
--> statement-breakpoint
CREATE FUNCTION zhixu_protect_order_opening() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Opening migration history cannot be deleted'; END IF;
  IF TG_TABLE_NAME='order_opening_requests' THEN RAISE EXCEPTION 'Opening request history is immutable'; END IF;
  IF OLD.status<>'active' OR NEW.status<>'void'
    OR (to_jsonb(NEW)-ARRAY['status','voided_by_user_id','voided_at','void_reason']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','voided_by_user_id','voided_at','void_reason']) THEN
    RAISE EXCEPTION 'Opening snapshot is immutable; void and create a corrected snapshot';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_opening_snapshot_immutable BEFORE UPDATE OR DELETE ON order_opening_balances FOR EACH ROW EXECUTE FUNCTION zhixu_protect_order_opening();
CREATE TRIGGER order_opening_request_immutable BEFORE UPDATE OR DELETE ON order_opening_requests FOR EACH ROW EXECUTE FUNCTION zhixu_protect_order_opening();
