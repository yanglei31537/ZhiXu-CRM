CREATE TABLE settlement_return_credits (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  credit_number text NOT NULL,
  return_id integer NOT NULL,
  kind text NOT NULL,
  order_id integer,
  purchase_receipt_id integer,
  business_date date NOT NULL,
  amount numeric(30,2) NOT NULL,
  reason text NOT NULL,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT settlement_return_credits_return_fk FOREIGN KEY (return_id,company_id) REFERENCES inventory_returns(id,company_id),
  CONSTRAINT settlement_return_credits_order_fk FOREIGN KEY (order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT settlement_return_credits_receipt_fk FOREIGN KEY (purchase_receipt_id,company_id) REFERENCES purchase_receipts(id,company_id),
  CONSTRAINT settlement_return_credits_source_check CHECK (
    (kind='sales_return' AND order_id IS NOT NULL AND purchase_receipt_id IS NULL)
    OR (kind='purchase_return' AND order_id IS NULL AND purchase_receipt_id IS NOT NULL)),
  CONSTRAINT settlement_return_credits_amount_check CHECK (amount>=0),
  CONSTRAINT settlement_return_credits_reason_check CHECK (char_length(btrim(reason)) BETWEEN 4 AND 500)
);
--> statement-breakpoint
CREATE UNIQUE INDEX settlement_return_credits_identity_company_uidx ON settlement_return_credits(id,company_id);
CREATE UNIQUE INDEX settlement_return_credits_number_uidx ON settlement_return_credits(company_id,credit_number);
CREATE UNIQUE INDEX settlement_return_credits_return_uidx ON settlement_return_credits(return_id);
CREATE INDEX settlement_return_credits_order_idx ON settlement_return_credits(company_id,order_id);
CREATE INDEX settlement_return_credits_receipt_idx ON settlement_return_credits(company_id,purchase_receipt_id);
--> statement-breakpoint
CREATE TABLE settlement_credit_allocations (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  credit_id integer NOT NULL,
  bill_id integer NOT NULL,
  amount numeric(20,2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT settlement_credit_allocations_credit_fk FOREIGN KEY (credit_id,company_id) REFERENCES settlement_return_credits(id,company_id),
  CONSTRAINT settlement_credit_allocations_bill_fk FOREIGN KEY (bill_id,company_id) REFERENCES settlement_bills(id,company_id),
  CONSTRAINT settlement_credit_allocations_amount_check CHECK (amount>0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX settlement_credit_allocations_bill_credit_uidx ON settlement_credit_allocations(credit_id,bill_id);
CREATE INDEX settlement_credit_allocations_bill_idx ON settlement_credit_allocations(company_id,bill_id);
CREATE TRIGGER settlement_return_credits_append_only BEFORE UPDATE OR DELETE ON settlement_return_credits FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER settlement_return_credits_reject_truncate BEFORE TRUNCATE ON settlement_return_credits FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER settlement_credit_allocations_append_only BEFORE UPDATE OR DELETE ON settlement_credit_allocations FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER settlement_credit_allocations_reject_truncate BEFORE TRUNCATE ON settlement_credit_allocations FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_return_credit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source inventory_returns%ROWTYPE;
DECLARE source_amount numeric;
DECLARE credited numeric;
BEGIN
  SELECT * INTO source FROM inventory_returns WHERE id=NEW.return_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR ROW(NEW.kind,NEW.order_id,NEW.purchase_receipt_id,NEW.business_date,NEW.amount)
    IS DISTINCT FROM ROW(source.kind,source.order_id,source.purchase_receipt_id,source.business_date,source.amount_including_tax) THEN
    RAISE EXCEPTION 'return credit must match posted return source and amount' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='sales_return' THEN
    SELECT amount_including_tax INTO source_amount FROM orders WHERE id=NEW.order_id AND company_id=NEW.company_id FOR UPDATE;
    SELECT COALESCE(SUM(amount),0) INTO credited FROM settlement_return_credits WHERE order_id=NEW.order_id AND company_id=NEW.company_id;
  ELSE
    PERFORM id FROM purchase_receipts WHERE id=NEW.purchase_receipt_id AND company_id=NEW.company_id FOR UPDATE;
    SELECT COALESCE(SUM(amount_including_tax),0) INTO source_amount FROM purchase_receipt_lines WHERE receipt_id=NEW.purchase_receipt_id AND company_id=NEW.company_id;
    SELECT COALESCE(SUM(amount),0) INTO credited FROM settlement_return_credits WHERE purchase_receipt_id=NEW.purchase_receipt_id AND company_id=NEW.company_id;
  END IF;
  IF credited+NEW.amount>source_amount THEN RAISE EXCEPTION 'return credit exceeds original source amount' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER settlement_return_credits_insert_guard BEFORE INSERT ON settlement_return_credits FOR EACH ROW EXECUTE FUNCTION zhixu_guard_return_credit();
CREATE FUNCTION zhixu_guard_credit_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE credit settlement_return_credits%ROWTYPE;
DECLARE bill settlement_bills%ROWTYPE;
DECLARE assigned numeric;
BEGIN
  SELECT * INTO credit FROM settlement_return_credits WHERE id=NEW.credit_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'credit not found' USING ERRCODE='23514'; END IF;
  SELECT * INTO bill FROM settlement_bills WHERE id=NEW.bill_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR bill.status<>'open' OR credit.business_date<bill.business_date OR
    ROW(credit.order_id,credit.purchase_receipt_id) IS DISTINCT FROM ROW(bill.order_id,bill.purchase_receipt_id) THEN
    RAISE EXCEPTION 'credit allocation source or date mismatch' USING ERRCODE='23514';
  END IF;
  SELECT COALESCE(SUM(amount),0) INTO assigned FROM settlement_credit_allocations WHERE credit_id=credit.id AND company_id=NEW.company_id;
  IF assigned+NEW.amount>credit.amount THEN RAISE EXCEPTION 'credit overallocated' USING ERRCODE='23514'; END IF;
  SELECT COALESCE(SUM(amount),0) INTO assigned FROM settlement_credit_allocations WHERE bill_id=bill.id AND company_id=NEW.company_id;
  IF assigned+NEW.amount>bill.amount THEN RAISE EXCEPTION 'bill overcredited' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER settlement_credit_allocations_insert_guard BEFORE INSERT ON settlement_credit_allocations FOR EACH ROW EXECUTE FUNCTION zhixu_guard_credit_allocation();
CREATE FUNCTION zhixu_guard_return_financial_completion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM inventory_returns r JOIN settlement_return_credits c ON c.return_id=r.id AND c.company_id=r.company_id
    WHERE r.id=NEW.id AND r.company_id=NEW.company_id AND r.financial_status='processed' AND c.amount=r.amount_including_tax) THEN
    RAISE EXCEPTION 'inventory return and its financial credit must commit together' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER inventory_returns_financial_completion AFTER INSERT OR UPDATE ON inventory_returns DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_guard_return_financial_completion();
--> statement-breakpoint
ALTER TABLE settlement_payments DROP CONSTRAINT settlement_payments_event_check;
ALTER TABLE settlement_payments ADD CONSTRAINT settlement_payments_event_check CHECK (
  (event_type='payment' AND reversal_of_id IS NULL)
  OR (event_type='refund' AND reversal_of_id IS NULL AND reason IS NOT NULL AND char_length(btrim(reason)) BETWEEN 4 AND 500)
  OR (event_type IN ('reversal','refund_reversal') AND reversal_of_id IS NOT NULL AND reversal_of_id<>id AND reason IS NOT NULL AND char_length(btrim(reason)) BETWEEN 4 AND 500));
ALTER TABLE settlement_requests DROP CONSTRAINT settlement_requests_action_check;
ALTER TABLE settlement_requests ADD CONSTRAINT settlement_requests_action_check CHECK (action IN ('create_account','create_bill','pay','reverse_payment','refund','reverse_refund','cancel_bill'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION zhixu_guard_settlement_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE original settlement_payments%ROWTYPE;
DECLARE bill settlement_bills%ROWTYPE;
DECLARE paid numeric;
DECLARE credited numeric;
DECLARE latest_date date;
BEGIN
  SELECT * INTO bill FROM settlement_bills WHERE id=NEW.bill_id AND company_id=NEW.company_id FOR UPDATE;
  IF NOT FOUND OR bill.status<>'open' OR NEW.business_date<bill.business_date THEN RAISE EXCEPTION 'payment bill is not open or date is invalid' USING ERRCODE='23514'; END IF;
  SELECT MAX(day) INTO latest_date FROM (
    SELECT business_date AS day FROM settlement_payments WHERE bill_id=NEW.bill_id AND company_id=NEW.company_id
    UNION ALL SELECT c.business_date FROM settlement_credit_allocations a JOIN settlement_return_credits c ON c.id=a.credit_id AND c.company_id=a.company_id WHERE a.bill_id=NEW.bill_id AND a.company_id=NEW.company_id
  ) dates;
  IF NEW.business_date<latest_date THEN RAISE EXCEPTION 'payment precedes latest bill event' USING ERRCODE='23514'; END IF;
  SELECT COALESCE(SUM(CASE WHEN event_type IN ('payment','refund_reversal') THEN amount ELSE -amount END),0) INTO paid FROM settlement_payments WHERE bill_id=NEW.bill_id AND company_id=NEW.company_id;
  SELECT COALESCE(SUM(amount),0) INTO credited FROM settlement_credit_allocations WHERE bill_id=NEW.bill_id AND company_id=NEW.company_id;
  IF NEW.event_type IN ('reversal','refund_reversal') THEN
    SELECT * INTO original FROM settlement_payments WHERE id=NEW.reversal_of_id AND company_id=NEW.company_id;
    IF NOT FOUND OR original.event_type<>(CASE WHEN NEW.event_type='reversal' THEN 'payment' ELSE 'refund' END) OR NEW.business_date<original.business_date THEN
      RAISE EXCEPTION 'invalid reversal source' USING ERRCODE='23514';
    END IF;
    IF NEW.event_type='reversal' AND paid-NEW.amount<0 THEN RAISE EXCEPTION 'reversal produces negative net payment' USING ERRCODE='23514'; END IF;
  ELSIF NEW.event_type='refund' THEN
    IF NEW.amount>paid-(bill.amount-credited) THEN RAISE EXCEPTION 'refund exceeds return credit overpayment' USING ERRCODE='23514'; END IF;
  ELSE
    IF paid+NEW.amount>bill.amount-credited THEN RAISE EXCEPTION 'payment exceeds net unsettled amount' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION zhixu_guard_settlement_bill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'settlement bills must be cancelled, not deleted' USING ERRCODE='55000'; END IF;
  IF ROW(NEW.id,NEW.company_id,NEW.bill_number,NEW.direction,NEW.source_type,NEW.order_id,NEW.purchase_receipt_id,NEW.source_number,NEW.party_name,NEW.business_date,NEW.due_date,NEW.amount,NEW.notes,NEW.created_by_user_id,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.bill_number,OLD.direction,OLD.source_type,OLD.order_id,OLD.purchase_receipt_id,OLD.source_number,OLD.party_name,OLD.business_date,OLD.due_date,OLD.amount,OLD.notes,OLD.created_by_user_id,OLD.created_at)
     OR OLD.status='cancelled' OR NEW.revision<>OLD.revision+1 THEN
    RAISE EXCEPTION 'posted settlement bill facts are immutable' USING ERRCODE='55000';
  END IF;
  IF NEW.status='cancelled' THEN
    IF EXISTS(SELECT 1 FROM settlement_credit_allocations WHERE bill_id=OLD.id AND company_id=OLD.company_id) THEN
      RAISE EXCEPTION 'credited bill cannot be cancelled' USING ERRCODE='55000';
    END IF;
    IF EXISTS(SELECT 1 FROM settlement_payments WHERE bill_id=OLD.id AND company_id=OLD.company_id
      HAVING SUM(CASE WHEN event_type IN ('payment','refund_reversal') THEN amount ELSE -amount END)<>0) THEN
      RAISE EXCEPTION 'settlement bill has net payments' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END; $$;
