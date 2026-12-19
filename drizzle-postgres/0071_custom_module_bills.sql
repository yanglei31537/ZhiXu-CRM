ALTER TABLE settlement_bills
  ADD COLUMN module_record_id integer,
  ADD CONSTRAINT settlement_bills_module_company_fk FOREIGN KEY (module_record_id,company_id) REFERENCES custom_module_records(id,company_id),
  DROP CONSTRAINT settlement_bills_source_check,
  ADD CONSTRAINT settlement_bills_source_check CHECK (
    (direction='receivable' AND source_type='sales_order' AND order_id IS NOT NULL AND purchase_receipt_id IS NULL AND module_record_id IS NULL)
    OR (direction='payable' AND source_type='purchase_receipt' AND order_id IS NULL AND purchase_receipt_id IS NOT NULL AND module_record_id IS NULL)
    OR (direction IN ('receivable','payable') AND source_type='module_record' AND order_id IS NULL AND purchase_receipt_id IS NULL AND module_record_id IS NOT NULL));
--> statement-breakpoint
-- A corrected record requires a fresh approval. Cancellation never frees the original source for reuse.
CREATE UNIQUE INDEX settlement_bills_module_company_uidx ON settlement_bills(company_id,module_record_id) WHERE module_record_id IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_module_bill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.module_record_id IS DISTINCT FROM OLD.module_record_id THEN
      RAISE EXCEPTION 'settlement module source cannot change' USING ERRCODE='55000';
    END IF;
  ELSIF NEW.module_record_id IS NOT NULL THEN
    PERFORM 1 FROM custom_module_records r
      WHERE r.company_id=NEW.company_id AND r.id=NEW.module_record_id AND r.status='posted'
        AND r.mode=NEW.direction AND r.amount=NEW.amount AND r.business_date=NEW.business_date
        AND r.party_name=NEW.party_name AND r.approved_by_user_id=NEW.created_by_user_id
        AND r.due_date IS NOT DISTINCT FROM NEW.due_date FOR UPDATE;
    IF NOT FOUND OR NEW.status<>'open' THEN
      RAISE EXCEPTION 'settlement module source invalid' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END; $$;
--> statement-breakpoint
CREATE TRIGGER settlement_bills_module_guard BEFORE INSERT OR UPDATE OF module_record_id ON settlement_bills
  FOR EACH ROW EXECUTE FUNCTION zhixu_guard_module_bill();
--> statement-breakpoint
-- Check both directions at commit, after approval with its bill or a cancellation with its void.
CREATE FUNCTION zhixu_check_module_posting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE record_id integer;
BEGIN
  IF TG_TABLE_NAME='settlement_bills' THEN
    record_id := NEW.module_record_id;
  ELSE
    record_id := NEW.id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM custom_module_records r
    LEFT JOIN settlement_bills b ON b.company_id=r.company_id AND b.module_record_id=r.id
    WHERE r.company_id=NEW.company_id AND r.id=record_id AND (
      (r.mode IN ('receivable','payable') AND r.status='posted' AND b.id IS NULL)
      OR (b.id IS NOT NULL AND (
        r.mode IS DISTINCT FROM b.direction OR r.amount IS DISTINCT FROM b.amount
        OR r.business_date IS DISTINCT FROM b.business_date OR r.due_date IS DISTINCT FROM b.due_date
        OR r.party_name IS DISTINCT FROM b.party_name OR r.approved_by_user_id IS DISTINCT FROM b.created_by_user_id
        OR r.status IS DISTINCT FROM (CASE WHEN b.status='cancelled' THEN 'void' ELSE 'posted' END)
      ))
    )
  ) THEN
    RAISE EXCEPTION 'module record and bill must agree' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END; $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER module_records_posting_guard AFTER INSERT OR UPDATE ON custom_module_records
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_check_module_posting();
CREATE CONSTRAINT TRIGGER module_bills_posting_guard AFTER INSERT OR UPDATE ON settlement_bills
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.module_record_id IS NOT NULL)
  EXECUTE FUNCTION zhixu_check_module_posting();
