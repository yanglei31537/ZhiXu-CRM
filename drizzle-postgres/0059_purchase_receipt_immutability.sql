-- Candidate 0059: append-only purchase receipt facts and their original stock posting.
-- No money, quantities, versions, requests, balances or existing business timestamps are repaired.
-- One DO statement is atomic even without an outer migration transaction.
DO $migration$
DECLARE entry record;
BEGIN
 BEGIN
  LOCK TABLE purchase_orders,purchase_order_lines,purchase_receipts,purchase_receipt_lines,
   inventory_documents,inventory_document_lines,inventory_movements IN ACCESS EXCLUSIVE MODE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION '采购或库存记录正在使用，收货保护升级未执行；请暂停相关操作后重试，历史数据未修改。'
   USING ERRCODE='P0059',DETAIL='purchase_receipt_upgrade_busy';
 END;

 -- Legacy receipts are explicitly not considered to have been created by the upgrade transaction.
 ALTER TABLE purchase_receipts ADD COLUMN creation_transaction_id bigint NOT NULL DEFAULT 0;
 ALTER TABLE purchase_receipts ALTER COLUMN creation_transaction_id SET DEFAULT txid_current();

 CREATE FUNCTION zhixu_validate_purchase_receipt_stock(cid integer,did integer) RETURNS void LANGUAGE plpgsql AS $fn$
 DECLARE d inventory_documents%ROWTYPE; r purchase_receipts%ROWTYPE; o purchase_orders%ROWTYPE;
  l purchase_receipt_lines%ROWTYPE; p purchase_order_lines%ROWTYPE; dl inventory_document_lines%ROWTYPE;
  total integer; before_qty numeric; total_qty numeric;
 BEGIN
  SELECT * INTO d FROM inventory_documents WHERE company_id=cid AND id=did;
  SELECT * INTO r FROM purchase_receipts WHERE company_id=cid AND inventory_document_id=did;
  IF d.document_type IS DISTINCT FROM 'purchase_receipt' THEN
   IF r.id IS NOT NULL OR d.reference_entity_type='purchase_order' THEN
    RAISE EXCEPTION 'Purchase receipt must retain its original purchase stock document' USING ERRCODE='23514';
   END IF;
   IF EXISTS(SELECT 1 FROM inventory_movements WHERE company_id=cid AND document_id=did AND movement_type='purchase_in') THEN
    RAISE EXCEPTION 'Purchase receipt movement requires a genuine purchase receipt document' USING ERRCODE='23514';
   END IF;
   RETURN;
  END IF;
  SELECT * INTO o FROM purchase_orders WHERE company_id=cid AND id=r.purchase_order_id;
  SELECT count(*) INTO total FROM purchase_receipt_lines WHERE company_id=cid AND receipt_id=r.id;
  IF r.id IS NULL OR o.id IS NULL OR total NOT BETWEEN 1 AND 100
   OR NOT COALESCE(o.status IN ('partial_received','received','closed'),false)
   OR o.approved_by_user_id IS NULL OR o.approved_at IS NULL
   OR d.status IS DISTINCT FROM 'posted' OR d.warehouse_id IS DISTINCT FROM o.warehouse_id
   OR d.target_warehouse_id IS NOT NULL OR d.reference_entity_type IS DISTINCT FROM 'purchase_order'
   OR d.reference_entity_id IS DISTINCT FROM o.id::text OR d.business_date IS DISTINCT FROM r.business_date
   OR r.business_date<o.order_date OR d.created_by_user_id IS DISTINCT FROM r.created_by_user_id
   OR d.approved_by_user_id IS DISTINCT FROM o.approved_by_user_id OR d.approved_at IS DISTINCT FROM o.approved_at
   OR (SELECT count(*) FROM inventory_document_lines WHERE company_id=cid AND document_id=did)<>total
   OR (SELECT count(*) FROM inventory_movements WHERE company_id=cid AND document_id=did)<>total
   OR EXISTS(SELECT 1 FROM inventory_movements reversal JOIN inventory_movements original ON original.id=reversal.reversal_of_id AND original.company_id=reversal.company_id
     WHERE original.company_id=cid AND original.document_id=did) THEN
   RAISE EXCEPTION 'Purchase receipt source, warehouse, actor, date or complete stock posting is inconsistent' USING ERRCODE='23514';
  END IF;
  FOR l IN SELECT * FROM purchase_receipt_lines WHERE company_id=cid AND receipt_id=r.id ORDER BY id LOOP
   SELECT * INTO p FROM purchase_order_lines WHERE company_id=cid AND id=l.purchase_order_line_id AND purchase_order_id=r.purchase_order_id;
   SELECT * INTO dl FROM inventory_document_lines WHERE company_id=cid AND id=l.inventory_document_line_id AND document_id=did;
   SELECT COALESCE(SUM(quantity),0),COALESCE(SUM(quantity) FILTER(WHERE (receipt_id,id)<(l.receipt_id,l.id)),0)
    INTO total_qty,before_qty FROM purchase_receipt_lines WHERE company_id=cid AND purchase_order_line_id=l.purchase_order_line_id;
   IF p.id IS NULL OR dl.id IS NULL OR l.purchase_order_id IS DISTINCT FROM o.id OR l.inventory_document_id IS DISTINCT FROM did
    OR l.product_id IS DISTINCT FROM p.product_id OR l.unit_price IS DISTINCT FROM p.unit_price OR l.tax_rate IS DISTINCT FROM p.tax_rate
    OR l.quantity<=0 OR l.quantity_before IS DISTINCT FROM before_qty OR p.received_quantity IS DISTINCT FROM total_qty
    OR p.received_quantity>p.quantity-p.closed_quantity OR char_length(btrim(p.unit))=0
    OR l.amount_excluding_tax IS DISTINCT FROM ROUND((before_qty+l.quantity)*l.unit_price,2)-ROUND(before_qty*l.unit_price,2)
    OR l.tax_amount IS DISTINCT FROM ROUND(ROUND((before_qty+l.quantity)*l.unit_price,2)*l.tax_rate,2)-ROUND(ROUND(before_qty*l.unit_price,2)*l.tax_rate,2)
    OR l.amount_including_tax IS DISTINCT FROM l.amount_excluding_tax+l.tax_amount
    OR dl.product_id IS DISTINCT FROM l.product_id OR dl.quantity IS DISTINCT FROM l.quantity OR dl.unit_cost IS DISTINCT FROM l.unit_price
    OR dl.batch_number IS DISTINCT FROM l.batch_number OR dl.line_number NOT BETWEEN 1 AND total
    OR (SELECT count(*) FROM inventory_movements m WHERE m.company_id=cid AND m.document_id=did AND m.document_line_id=dl.id)<>1
    OR (SELECT count(*) FROM inventory_movements m WHERE m.company_id=cid AND m.document_id=did AND m.document_line_id=dl.id
      AND m.warehouse_id=o.warehouse_id AND m.product_id=l.product_id AND m.movement_type='purchase_in' AND m.business_date=r.business_date
      AND m.quantity_delta=l.quantity AND m.unit_cost=l.unit_price AND m.batch_number=l.batch_number AND m.created_by_user_id=r.created_by_user_id
      AND m.reversal_of_id IS NULL)<>1 THEN
    RAISE EXCEPTION 'Purchase receipt line must match its original source, cumulative amounts and exactly one original stock movement' USING ERRCODE='23514';
   END IF;
  END LOOP;
 END $fn$;

 CREATE FUNCTION zhixu_validate_purchase_received_total(cid integer,oid integer) RETURNS void LANGUAGE plpgsql AS $fn$
 DECLARE o purchase_orders%ROWTYPE; has_receipts boolean; all_received boolean;
 BEGIN
  SELECT * INTO o FROM purchase_orders WHERE company_id=cid AND id=oid;
  IF o.id IS NULL THEN RETURN; END IF;
  IF EXISTS(SELECT 1 FROM purchase_order_lines p WHERE p.company_id=cid AND p.purchase_order_id=oid
   AND p.received_quantity IS DISTINCT FROM COALESCE((SELECT SUM(r.quantity) FROM purchase_receipt_lines r WHERE r.company_id=cid AND r.purchase_order_line_id=p.id),0)) THEN
   RAISE EXCEPTION 'Purchase received quantity must equal immutable original receipt lines' USING ERRCODE='23514';
  END IF;
  SELECT EXISTS(SELECT 1 FROM purchase_receipts WHERE company_id=cid AND purchase_order_id=oid) INTO has_receipts;
  IF has_receipts THEN
   SELECT NOT EXISTS(SELECT 1 FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid AND received_quantity<quantity) INTO all_received;
   IF NOT COALESCE(o.status='closed' OR (all_received AND o.status='received') OR (NOT all_received AND o.status='partial_received'),false) THEN
    RAISE EXCEPTION 'Purchase state must preserve its actual original receipt quantities' USING ERRCODE='23514';
   END IF;
  END IF;
 END $fn$;

 -- Inspect historical facts first. Any inconsistency aborts this whole DO, including the new metadata column.
 FOR entry IN SELECT company_id,id FROM inventory_documents WHERE document_type='purchase_receipt' OR reference_entity_type='purchase_order'
  UNION SELECT company_id,inventory_document_id FROM purchase_receipts
  UNION SELECT company_id,document_id FROM inventory_movements WHERE movement_type='purchase_in' LOOP
  PERFORM zhixu_validate_purchase_receipt_stock(entry.company_id,entry.id);
 END LOOP;
 FOR entry IN SELECT company_id,id FROM purchase_orders LOOP
  PERFORM zhixu_validate_purchase_received_total(entry.company_id,entry.id);
 END LOOP;

 CREATE FUNCTION zhixu_purchase_receipt_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE r purchase_receipts%ROWTYPE; o purchase_orders%ROWTYPE;
 BEGIN
  SELECT * INTO o FROM purchase_orders WHERE company_id=NEW.company_id AND id=NEW.purchase_order_id FOR UPDATE;
  IF o.id IS NULL OR NOT COALESCE(o.status IN ('approved','partial_received'),false) OR o.approved_by_user_id IS NULL OR o.approved_at IS NULL THEN
   RAISE EXCEPTION 'Only an approved unfinished purchase can receive new original receipts' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='purchase_receipts' THEN
   IF NEW.creation_transaction_id IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'New purchase receipt must belong to its actual creation transaction' USING ERRCODE='23514'; END IF;
  ELSE
   SELECT * INTO r FROM purchase_receipts WHERE company_id=NEW.company_id AND id=NEW.receipt_id AND purchase_order_id=NEW.purchase_order_id;
   IF r.id IS NULL OR r.creation_transaction_id IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'Cannot append lines to a previously posted purchase receipt' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER purchase_receipt_insert_guard BEFORE INSERT ON purchase_receipts FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_receipt_insert_guard();
 CREATE TRIGGER purchase_receipt_line_insert_guard BEFORE INSERT ON purchase_receipt_lines FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_receipt_insert_guard();
 CREATE TRIGGER purchase_receipts_immutable BEFORE UPDATE OR DELETE ON purchase_receipts FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
 CREATE TRIGGER purchase_receipt_lines_immutable BEFORE UPDATE OR DELETE ON purchase_receipt_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
 CREATE TRIGGER purchase_receipts_no_truncate BEFORE TRUNCATE ON purchase_receipts FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
 CREATE TRIGGER purchase_receipt_lines_no_truncate BEFORE TRUNCATE ON purchase_receipt_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();

 CREATE FUNCTION zhixu_purchase_stock_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE d inventory_documents%ROWTYPE; old_d inventory_documents%ROWTYPE; r purchase_receipts%ROWTYPE; o purchase_orders%ROWTYPE;
 BEGIN
  IF TG_OP<>'INSERT' THEN
   IF TG_TABLE_NAME='inventory_documents' THEN old_d:=OLD;
   ELSE SELECT * INTO old_d FROM inventory_documents WHERE company_id=OLD.company_id AND id=OLD.document_id; END IF;
   IF old_d.document_type='purchase_receipt' OR old_d.reference_entity_type='purchase_order'
    OR EXISTS(SELECT 1 FROM purchase_receipts WHERE company_id=old_d.company_id AND inventory_document_id=old_d.id) THEN
    RAISE EXCEPTION 'Original purchase receipt stock history cannot be changed, deleted or reassigned' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='inventory_documents' THEN d:=NEW;
  ELSE SELECT * INTO d FROM inventory_documents WHERE company_id=NEW.company_id AND id=NEW.document_id; END IF;
  IF TG_TABLE_NAME='inventory_movements' THEN
   IF NEW.reversal_of_id IS NOT NULL AND EXISTS(SELECT 1 FROM inventory_movements m JOIN inventory_documents x ON x.id=m.document_id AND x.company_id=m.company_id
    WHERE m.id=NEW.reversal_of_id AND m.company_id=NEW.company_id AND (x.document_type='purchase_receipt' OR x.reference_entity_type='purchase_order'
     OR EXISTS(SELECT 1 FROM purchase_receipts pr WHERE pr.company_id=x.company_id AND pr.inventory_document_id=x.id))) THEN
    RAISE EXCEPTION 'Original purchase receipts require explicit purchase returns, not a generic reversal' USING ERRCODE='23514'; END IF;
   IF NEW.movement_type='purchase_in' AND d.document_type IS DISTINCT FROM 'purchase_receipt' THEN
    RAISE EXCEPTION 'Purchase receipt movement requires a genuine purchase receipt source' USING ERRCODE='23514'; END IF;
  END IF;
  IF d.document_type='purchase_receipt' OR d.reference_entity_type='purchase_order'
   OR EXISTS(SELECT 1 FROM purchase_receipts WHERE company_id=d.company_id AND inventory_document_id=d.id) THEN
   IF TG_OP<>'INSERT' OR d.document_type IS DISTINCT FROM 'purchase_receipt' OR d.reference_entity_type IS DISTINCT FROM 'purchase_order'
    OR d.reference_entity_id IS NULL OR d.reference_entity_id!~'^[1-9][0-9]{0,9}$' THEN
    RAISE EXCEPTION 'Purchase stock identity cannot be forged or reassigned' USING ERRCODE='23514'; END IF;
   SELECT * INTO o FROM purchase_orders WHERE company_id=d.company_id AND id=d.reference_entity_id::bigint FOR UPDATE;
   IF o.id IS NULL OR NOT COALESCE(o.status IN ('approved','partial_received'),false) THEN
    RAISE EXCEPTION 'Cannot append stock to a finished or unapproved purchase' USING ERRCODE='23514'; END IF;
   IF TG_TABLE_NAME<>'inventory_documents' THEN
    SELECT * INTO r FROM purchase_receipts WHERE company_id=d.company_id AND inventory_document_id=d.id;
    IF r.id IS NULL OR r.creation_transaction_id IS DISTINCT FROM txid_current() THEN
     RAISE EXCEPTION 'Cannot append stock to a previously posted purchase receipt' USING ERRCODE='23514'; END IF;
   END IF;
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER purchase_stock_document_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_documents FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_stock_guard();
 CREATE TRIGGER purchase_stock_line_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_document_lines FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_stock_guard();
 CREATE TRIGGER purchase_stock_movement_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_stock_guard();
 CREATE FUNCTION zhixu_purchase_stock_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF EXISTS(SELECT 1 FROM purchase_receipts) OR EXISTS(SELECT 1 FROM inventory_documents WHERE document_type='purchase_receipt' OR reference_entity_type='purchase_order') THEN
   RAISE EXCEPTION 'Original purchase stock documents, lines and movements cannot be truncated' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END $fn$;
 CREATE TRIGGER purchase_stock_documents_no_truncate BEFORE TRUNCATE ON inventory_documents FOR EACH STATEMENT EXECUTE FUNCTION zhixu_purchase_stock_no_truncate();
 CREATE TRIGGER purchase_stock_lines_no_truncate BEFORE TRUNCATE ON inventory_document_lines FOR EACH STATEMENT EXECUTE FUNCTION zhixu_purchase_stock_no_truncate();
 CREATE TRIGGER purchase_stock_movements_no_truncate BEFORE TRUNCATE ON inventory_movements FOR EACH STATEMENT EXECUTE FUNCTION zhixu_purchase_stock_no_truncate();

 CREATE FUNCTION zhixu_purchase_receipt_final() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE did integer;
 BEGIN
  IF TG_TABLE_NAME='inventory_documents' THEN did:=NEW.id;
  ELSIF TG_TABLE_NAME IN('purchase_receipts','purchase_receipt_lines') THEN did:=NEW.inventory_document_id;
  ELSE did:=NEW.document_id; END IF;
  PERFORM zhixu_validate_purchase_receipt_stock(NEW.company_id,did);
  RETURN NULL;
 END $fn$;
 -- Recheck each insertion, not only the header: SET CONSTRAINTS ... IMMEDIATE cannot open a later-append hole.
 CREATE CONSTRAINT TRIGGER purchase_stock_document_final AFTER INSERT ON inventory_documents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_receipt_final();
 CREATE CONSTRAINT TRIGGER purchase_stock_line_final AFTER INSERT ON inventory_document_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_receipt_final();
 CREATE CONSTRAINT TRIGGER purchase_stock_movement_final AFTER INSERT ON inventory_movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_receipt_final();
 CREATE CONSTRAINT TRIGGER purchase_receipt_final AFTER INSERT ON purchase_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_receipt_final();
 CREATE CONSTRAINT TRIGGER purchase_receipt_line_final AFTER INSERT ON purchase_receipt_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_receipt_final();

 CREATE FUNCTION zhixu_purchase_received_total_final() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF TG_TABLE_NAME='purchase_orders' THEN PERFORM zhixu_validate_purchase_received_total(NEW.company_id,NEW.id);
  ELSE PERFORM zhixu_validate_purchase_received_total(NEW.company_id,NEW.purchase_order_id); END IF;
  RETURN NULL;
 END $fn$;
 CREATE CONSTRAINT TRIGGER purchase_received_order_final AFTER INSERT OR UPDATE ON purchase_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_received_total_final();
 CREATE CONSTRAINT TRIGGER purchase_received_line_final AFTER INSERT OR UPDATE ON purchase_order_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_received_total_final();
 CREATE FUNCTION zhixu_purchase_received_source_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF EXISTS(SELECT 1 FROM purchase_receipts WHERE company_id=OLD.company_id AND purchase_order_id=OLD.id)
   AND ROW(NEW.id,NEW.company_id,NEW.order_number,NEW.supplier_id,NEW.warehouse_id,NEW.order_date,NEW.created_by_user_id,NEW.approved_by_user_id,NEW.approved_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.order_number,OLD.supplier_id,OLD.warehouse_id,OLD.order_date,OLD.created_by_user_id,OLD.approved_by_user_id,OLD.approved_at) THEN
   RAISE EXCEPTION 'A received purchase must retain the original receipt source identity, party, warehouse, date and approval' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER purchase_received_source_guard BEFORE UPDATE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_received_source_guard();
 CREATE FUNCTION zhixu_purchase_received_line_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  -- Serialize against receiving: a snapshot taken before the first receipt must not authorize a later append.
  PERFORM id FROM purchase_orders WHERE company_id=NEW.company_id AND id=NEW.purchase_order_id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM purchase_receipts WHERE company_id=NEW.company_id AND purchase_order_id=NEW.purchase_order_id) THEN
   RAISE EXCEPTION 'A received purchase cannot gain additional original contract lines; create a separate purchase order' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER purchase_received_line_insert_guard BEFORE INSERT ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_received_line_insert_guard();
END
$migration$;
