CREATE UNIQUE INDEX purchase_receipts_identity_company_uidx ON purchase_receipts(id,company_id);
--> statement-breakpoint
CREATE TABLE cash_accounts (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  code text NOT NULL,
  name text NOT NULL,
  account_type text NOT NULL,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'active',
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cash_accounts_type_check CHECK (account_type IN ('cash','bank')),
  CONSTRAINT cash_accounts_currency_check CHECK (currency='CNY'),
  CONSTRAINT cash_accounts_status_check CHECK (status IN ('active','archived'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX cash_accounts_identity_company_uidx ON cash_accounts(id,company_id);
CREATE UNIQUE INDEX cash_accounts_company_code_uidx ON cash_accounts(company_id,code);
--> statement-breakpoint
CREATE TABLE settlement_bills (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  bill_number text NOT NULL,
  direction text NOT NULL,
  source_type text NOT NULL,
  order_id integer,
  purchase_receipt_id integer,
  source_number text NOT NULL,
  party_name text NOT NULL,
  business_date date NOT NULL,
  due_date date,
  amount numeric(20,2) NOT NULL,
  status text NOT NULL DEFAULT 'open',
  notes text NOT NULL DEFAULT '',
  cancel_reason text,
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT settlement_bills_order_company_fk FOREIGN KEY (order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT settlement_bills_receipt_company_fk FOREIGN KEY (purchase_receipt_id,company_id) REFERENCES purchase_receipts(id,company_id),
  CONSTRAINT settlement_bills_source_check CHECK (
    (direction='receivable' AND source_type='sales_order' AND order_id IS NOT NULL AND purchase_receipt_id IS NULL)
    OR (direction='payable' AND source_type='purchase_receipt' AND order_id IS NULL AND purchase_receipt_id IS NOT NULL)),
  CONSTRAINT settlement_bills_amount_check CHECK (amount>0),
  CONSTRAINT settlement_bills_status_check CHECK (status IN ('open','cancelled')),
  CONSTRAINT settlement_bills_revision_check CHECK (revision>0),
  CONSTRAINT settlement_bills_due_date_check CHECK (due_date IS NULL OR due_date>=business_date),
  CONSTRAINT settlement_bills_cancel_check CHECK (status<>'cancelled' OR (cancel_reason IS NOT NULL AND char_length(btrim(cancel_reason)) BETWEEN 4 AND 500))
);
--> statement-breakpoint
CREATE UNIQUE INDEX settlement_bills_identity_company_uidx ON settlement_bills(id,company_id);
CREATE UNIQUE INDEX settlement_bills_company_number_uidx ON settlement_bills(company_id,bill_number);
CREATE INDEX settlement_bills_order_idx ON settlement_bills(company_id,order_id,status);
CREATE INDEX settlement_bills_receipt_idx ON settlement_bills(company_id,purchase_receipt_id,status);
CREATE INDEX settlement_bills_date_idx ON settlement_bills(company_id,direction,business_date);
--> statement-breakpoint
CREATE TABLE settlement_payments (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  bill_id integer NOT NULL,
  account_id integer NOT NULL,
  event_type text NOT NULL,
  amount numeric(20,2) NOT NULL,
  business_date date NOT NULL,
  reference text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  reason text,
  reversal_of_id integer,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT settlement_payments_bill_company_fk FOREIGN KEY (bill_id,company_id) REFERENCES settlement_bills(id,company_id),
  CONSTRAINT settlement_payments_account_company_fk FOREIGN KEY (account_id,company_id) REFERENCES cash_accounts(id,company_id),
  CONSTRAINT settlement_payments_amount_check CHECK (amount>0),
  CONSTRAINT settlement_payments_event_check CHECK (
    (event_type='payment' AND reversal_of_id IS NULL)
    OR (event_type='reversal' AND reversal_of_id IS NOT NULL AND reversal_of_id<>id AND reason IS NOT NULL AND char_length(btrim(reason)) BETWEEN 4 AND 500))
);
--> statement-breakpoint
CREATE UNIQUE INDEX settlement_payments_reversal_uidx ON settlement_payments(reversal_of_id) WHERE reversal_of_id IS NOT NULL;
CREATE UNIQUE INDEX settlement_payments_identity_amount_uidx ON settlement_payments(id,bill_id,account_id,company_id,amount);
CREATE INDEX settlement_payments_bill_idx ON settlement_payments(company_id,bill_id,business_date);
CREATE INDEX settlement_payments_account_idx ON settlement_payments(company_id,account_id,business_date);
ALTER TABLE settlement_payments ADD CONSTRAINT settlement_payments_reversal_source_fk FOREIGN KEY (reversal_of_id,bill_id,account_id,company_id,amount) REFERENCES settlement_payments(id,bill_id,account_id,company_id,amount);
--> statement-breakpoint
CREATE TABLE settlement_requests (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  action text NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT settlement_requests_action_check CHECK (action IN ('create_account','create_bill','pay','reverse_payment','cancel_bill')),
  CONSTRAINT settlement_requests_response_check CHECK (jsonb_typeof(response_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX settlement_requests_scope_uidx ON settlement_requests(company_id,request_id);
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_settlement_bill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'settlement bills must be cancelled, not deleted' USING ERRCODE='55000'; END IF;
  IF ROW(NEW.id,NEW.company_id,NEW.bill_number,NEW.direction,NEW.source_type,NEW.order_id,NEW.purchase_receipt_id,NEW.source_number,NEW.party_name,NEW.business_date,NEW.due_date,NEW.amount,NEW.notes,NEW.created_by_user_id,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.bill_number,OLD.direction,OLD.source_type,OLD.order_id,OLD.purchase_receipt_id,OLD.source_number,OLD.party_name,OLD.business_date,OLD.due_date,OLD.amount,OLD.notes,OLD.created_by_user_id,OLD.created_at)
     OR OLD.status='cancelled' OR NEW.revision<>OLD.revision+1 THEN
    RAISE EXCEPTION 'posted settlement bill facts are immutable' USING ERRCODE='55000';
  END IF;
  IF NEW.status='cancelled' AND EXISTS(SELECT 1 FROM settlement_payments WHERE bill_id=OLD.id AND company_id=OLD.company_id HAVING SUM(CASE WHEN event_type='payment' THEN amount ELSE -amount END)<>0) THEN
    RAISE EXCEPTION 'settlement bill has net payments' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER settlement_bills_lifecycle_guard BEFORE UPDATE OR DELETE ON settlement_bills FOR EACH ROW EXECUTE FUNCTION zhixu_guard_settlement_bill();
CREATE TRIGGER settlement_bills_reject_truncate BEFORE TRUNCATE ON settlement_bills FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER settlement_payments_append_only BEFORE UPDATE OR DELETE ON settlement_payments FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER settlement_payments_reject_truncate BEFORE TRUNCATE ON settlement_payments FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_settlement_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE original settlement_payments%ROWTYPE;
DECLARE bill settlement_bills%ROWTYPE;
DECLARE paid numeric;
BEGIN
  SELECT * INTO bill FROM settlement_bills WHERE id=NEW.bill_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR bill.status<>'open' OR NEW.business_date<bill.business_date THEN RAISE EXCEPTION 'payment bill is not open or date is invalid' USING ERRCODE='23514'; END IF;
  IF NEW.event_type='reversal' THEN
    SELECT * INTO original FROM settlement_payments WHERE id=NEW.reversal_of_id AND company_id=NEW.company_id;
    IF NOT FOUND OR original.event_type<>'payment' OR NEW.business_date<original.business_date THEN RAISE EXCEPTION 'invalid payment reversal source' USING ERRCODE='23514'; END IF;
  ELSE
    SELECT COALESCE(SUM(CASE WHEN event_type='payment' THEN amount ELSE -amount END),0) INTO paid FROM settlement_payments WHERE bill_id=NEW.bill_id AND company_id=NEW.company_id;
    IF paid+NEW.amount>bill.amount THEN RAISE EXCEPTION 'payment exceeds unsettled bill amount' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER settlement_payments_insert_guard BEFORE INSERT ON settlement_payments FOR EACH ROW EXECUTE FUNCTION zhixu_guard_settlement_payment();
