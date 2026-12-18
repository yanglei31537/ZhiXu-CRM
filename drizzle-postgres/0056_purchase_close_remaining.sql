-- End only the unreceived commitment. Existing receipts, stock and payables stay unchanged.
DO $$ BEGIN
 LOCK TABLE purchase_orders,purchase_order_lines,purchase_order_versions,purchase_requests,purchase_receipts,purchase_receipt_lines IN ACCESS EXCLUSIVE MODE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
 RAISE EXCEPTION 'Purchase close upgrade requires a quiet purchase workspace; pause purchase writes and retry' USING ERRCODE='P0056';
END $$;
ALTER TABLE purchase_orders ADD COLUMN close_reason text;
ALTER TABLE purchase_orders ADD COLUMN closed_by_user_id integer REFERENCES users(id);
ALTER TABLE purchase_orders ADD COLUMN closed_at timestamptz;
ALTER TABLE purchase_order_lines ADD COLUMN closed_quantity numeric(20,6) NOT NULL DEFAULT 0;
ALTER TABLE purchase_orders DROP CONSTRAINT purchase_orders_status_check;
ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_status_check CHECK(status IN ('draft','approved','partial_received','received','cancelled','closed'));
ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_close_check CHECK(
 (status='closed' AND closed_by_user_id IS NOT NULL AND closed_at IS NOT NULL AND close_reason IS NOT NULL AND char_length(btrim(close_reason)) BETWEEN 4 AND 500 AND approved_by_user_id IS NOT NULL AND approved_at IS NOT NULL)
 OR (status<>'closed' AND closed_by_user_id IS NULL AND closed_at IS NULL AND close_reason IS NULL));
ALTER TABLE purchase_order_lines ADD CONSTRAINT purchase_order_lines_closed_quantity_check CHECK(closed_quantity>=0 AND received_quantity+closed_quantity<=quantity);
ALTER TABLE purchase_requests DROP CONSTRAINT purchase_requests_action_check;
ALTER TABLE purchase_requests ADD CONSTRAINT purchase_requests_action_check CHECK(action IN ('create','approve','receive','cancel','update_draft','copy','close_remaining'));
ALTER TABLE purchase_order_versions DROP CONSTRAINT purchase_order_versions_action_check;
ALTER TABLE purchase_order_versions ADD CONSTRAINT purchase_order_versions_action_check CHECK(action IN ('baseline','create','approve','receive','cancel','update_draft','copy','close_remaining'));
--> statement-breakpoint
CREATE TABLE purchase_order_closures (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 purchase_order_id integer NOT NULL,
 source_revision integer NOT NULL,
 closed_revision integer NOT NULL,
 reason text NOT NULL,
 actor_user_id integer NOT NULL REFERENCES users(id),
 request_id text NOT NULL,
 snapshot_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT purchase_order_closures_order_company_fk FOREIGN KEY(purchase_order_id,company_id) REFERENCES purchase_orders(id,company_id),
 CONSTRAINT purchase_order_closures_source_version_fk FOREIGN KEY(purchase_order_id,company_id,source_revision) REFERENCES purchase_order_versions(purchase_order_id,company_id,revision) DEFERRABLE INITIALLY DEFERRED,
 CONSTRAINT purchase_order_closures_closed_version_fk FOREIGN KEY(purchase_order_id,company_id,closed_revision) REFERENCES purchase_order_versions(purchase_order_id,company_id,revision) DEFERRABLE INITIALLY DEFERRED,
 CONSTRAINT purchase_order_closures_revision_check CHECK(source_revision>0 AND closed_revision=source_revision+1),
 CONSTRAINT purchase_order_closures_reason_check CHECK(char_length(btrim(reason)) BETWEEN 4 AND 500),
 CONSTRAINT purchase_order_closures_request_check CHECK(request_id ~ '^[A-Za-z0-9_-]{8,100}$'),
 CONSTRAINT purchase_order_closures_snapshot_check CHECK(jsonb_typeof(snapshot_json) IS NOT DISTINCT FROM 'object'
  AND snapshot_json->>'id' IS NOT DISTINCT FROM purchase_order_id::text
  AND snapshot_json->>'revision' IS NOT DISTINCT FROM closed_revision::text
  AND snapshot_json->>'status' IS NOT DISTINCT FROM 'closed'
  AND jsonb_typeof(snapshot_json->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(snapshot_json->'lines') BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX purchase_order_closures_order_uidx ON purchase_order_closures(purchase_order_id,company_id);
CREATE UNIQUE INDEX purchase_order_closures_request_uidx ON purchase_order_closures(company_id,request_id);
CREATE TRIGGER purchase_order_closures_append_only BEFORE UPDATE OR DELETE ON purchase_order_closures FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER purchase_order_closures_no_truncate BEFORE TRUNCATE ON purchase_order_closures FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_purchase_close_header_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.status='closed' THEN RAISE EXCEPTION 'Closed purchase order is immutable' USING ERRCODE='23514'; END IF;
  RETURN OLD;
 END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.status='closed' THEN RAISE EXCEPTION 'Purchase closing requires an existing approved revision' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF OLD.status='closed' THEN RAISE EXCEPTION 'Closed purchase order cannot be changed or reopened' USING ERRCODE='23514'; END IF;
 IF NEW.status='closed' THEN
  IF OLD.status NOT IN ('approved','partial_received') OR NEW.revision<>OLD.revision+1 OR NEW.closed_at IS DISTINCT FROM transaction_timestamp()
   OR (to_jsonb(NEW)-ARRAY['status','revision','updated_at','closed_at','closed_by_user_id','close_reason']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','revision','updated_at','closed_at','closed_by_user_id','close_reason'])
   OR NOT EXISTS(SELECT 1 FROM purchase_order_versions v WHERE v.purchase_order_id=OLD.id AND v.company_id=OLD.company_id AND v.revision=OLD.revision AND v.snapshot_json->>'status'=OLD.status)
  THEN RAISE EXCEPTION 'Closing may only end an approved unchanged purchase revision' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER purchase_orders_close_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_close_header_guard();
CREATE FUNCTION zhixu_purchase_close_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent purchase_orders%ROWTYPE;
BEGIN
 SELECT * INTO parent FROM purchase_orders WHERE id=COALESCE(NEW.purchase_order_id,OLD.purchase_order_id) AND company_id=COALESCE(NEW.company_id,OLD.company_id) FOR UPDATE;
 IF parent.status='closed' THEN RAISE EXCEPTION 'Closed purchase lines cannot change' USING ERRCODE='23514'; END IF;
 IF TG_OP='DELETE' THEN
  IF OLD.closed_quantity<>0 THEN RAISE EXCEPTION 'Closed purchase quantity cannot be removed' USING ERRCODE='23514'; END IF;
  RETURN OLD;
 END IF;
 IF TG_OP='INSERT' AND NEW.closed_quantity<>0 THEN RAISE EXCEPTION 'New purchase lines cannot already be closed' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' AND NEW.closed_quantity IS DISTINCT FROM OLD.closed_quantity THEN
  IF OLD.closed_quantity<>0 OR parent.status NOT IN ('approved','partial_received') OR NEW.closed_quantity<>OLD.quantity-OLD.received_quantity
   OR (to_jsonb(NEW)-ARRAY['closed_quantity','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['closed_quantity','updated_at'])
  THEN RAISE EXCEPTION 'Only the exact unchanged unreceived purchase quantity can be closed' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_lines_close_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_close_line_guard();
--> statement-breakpoint
CREATE FUNCTION zhixu_purchase_closed_receipt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='TRUNCATE' THEN
  IF EXISTS(SELECT 1 FROM purchase_orders WHERE status='closed') THEN RAISE EXCEPTION 'Closed purchase receipt history cannot be truncated' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
 PERFORM id FROM purchase_orders WHERE
  (TG_OP<>'INSERT' AND id=OLD.purchase_order_id AND company_id=OLD.company_id)
  OR (TG_OP<>'DELETE' AND id=NEW.purchase_order_id AND company_id=NEW.company_id)
  ORDER BY id FOR UPDATE;
 IF (TG_OP<>'INSERT' AND EXISTS(SELECT 1 FROM purchase_orders WHERE id=OLD.purchase_order_id AND company_id=OLD.company_id AND status='closed'))
  OR (TG_OP<>'DELETE' AND EXISTS(SELECT 1 FROM purchase_orders WHERE id=NEW.purchase_order_id AND company_id=NEW.company_id AND status='closed')) THEN
   RAISE EXCEPTION 'Closed purchase receipt history cannot be added removed or reassigned' USING ERRCODE='23514';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER purchase_receipts_closed_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_receipts FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_closed_receipt_guard();
CREATE TRIGGER purchase_receipt_lines_closed_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_receipt_lines FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_closed_receipt_guard();
CREATE TRIGGER purchase_receipts_closed_no_truncate BEFORE TRUNCATE ON purchase_receipts FOR EACH STATEMENT EXECUTE FUNCTION zhixu_purchase_closed_receipt_guard();
CREATE TRIGGER purchase_receipt_lines_closed_no_truncate BEFORE TRUNCATE ON purchase_receipt_lines FOR EACH STATEMENT EXECUTE FUNCTION zhixu_purchase_closed_receipt_guard();
CREATE TRIGGER purchase_order_lines_closed_no_truncate BEFORE TRUNCATE ON purchase_order_lines FOR EACH STATEMENT EXECUTE FUNCTION zhixu_purchase_closed_receipt_guard();
CREATE TRIGGER purchase_orders_closed_no_truncate BEFORE TRUNCATE ON purchase_orders FOR EACH STATEMENT EXECUTE FUNCTION zhixu_purchase_closed_receipt_guard();
CREATE FUNCTION zhixu_purchase_close_evidence_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent purchase_orders%ROWTYPE;
BEGIN
 SELECT * INTO parent FROM purchase_orders WHERE id=NEW.purchase_order_id AND company_id=NEW.company_id FOR UPDATE;
 IF NEW.action='close_remaining' AND parent.status IS DISTINCT FROM 'closed' THEN
  RAISE EXCEPTION 'Closing evidence requires the same closed order' USING ERRCODE='23514';
 END IF;
 IF parent.status='closed' THEN
  IF NEW.action<>'close_remaining' THEN RAISE EXCEPTION 'A closed purchase cannot gain fabricated future action history' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='purchase_order_versions' THEN
   IF NEW.revision<>parent.revision THEN RAISE EXCEPTION 'Only the actual closing revision can be appended' USING ERRCODE='23514'; END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM purchase_order_closures c WHERE c.company_id=NEW.company_id AND c.purchase_order_id=NEW.purchase_order_id
    AND c.request_id=NEW.request_id AND c.actor_user_id=NEW.actor_user_id AND c.closed_revision=parent.revision) THEN
   RAISE EXCEPTION 'Closing request must match the exact immutable closing provenance' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER purchase_versions_closed_insert_guard BEFORE INSERT ON purchase_order_versions FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_close_evidence_insert_guard();
CREATE TRIGGER purchase_requests_closed_insert_guard BEFORE INSERT ON purchase_requests FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_close_evidence_insert_guard();
--> statement-breakpoint
-- Validate the closing revision against authoritative rows, not a lossy audit summary.
CREATE FUNCTION zhixu_validate_purchase_close(cid integer,oid integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE o purchase_orders%ROWTYPE; c purchase_order_closures%ROWTYPE; v purchase_order_versions%ROWTYPE; prior purchase_order_versions%ROWTYPE;
 r purchase_requests%ROWTYPE; l purchase_order_lines%ROWTYPE; expected jsonb; old_expected jsonb; matched jsonb; source_line jsonb; h jsonb; row_count integer; qty numeric; received numeric; closed numeric;
BEGIN
 SELECT * INTO o FROM purchase_orders WHERE company_id=cid AND id=oid;
 IF NOT FOUND THEN RETURN; END IF;
 IF o.status<>'closed' THEN
  IF EXISTS(SELECT 1 FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid AND closed_quantity<>0)
    OR EXISTS(SELECT 1 FROM purchase_order_closures WHERE company_id=cid AND purchase_order_id=oid) THEN
   RAISE EXCEPTION 'Purchase closed quantities require a complete closed order' USING ERRCODE='23514';
  END IF;
  RETURN;
 END IF;
 SELECT * INTO c FROM purchase_order_closures WHERE company_id=cid AND purchase_order_id=oid;
 SELECT * INTO v FROM purchase_order_versions WHERE company_id=cid AND purchase_order_id=oid AND revision=o.revision;
 SELECT * INTO prior FROM purchase_order_versions WHERE company_id=cid AND purchase_order_id=oid AND revision=o.revision-1;
 SELECT * INTO r FROM purchase_requests WHERE company_id=cid AND request_id=c.request_id;
 IF c.id IS NULL OR v.id IS NULL OR prior.id IS NULL OR r.id IS NULL
  OR c.closed_revision<>o.revision OR c.source_revision<>o.revision-1 OR c.reason IS DISTINCT FROM o.close_reason
  OR c.actor_user_id IS DISTINCT FROM o.closed_by_user_id OR c.created_at IS DISTINCT FROM o.closed_at
  OR v.action<>'close_remaining' OR v.actor_user_id<>c.actor_user_id OR v.reason<>c.reason OR v.request_id<>c.request_id
  OR r.action<>'close_remaining' OR r.actor_user_id<>c.actor_user_id OR r.purchase_order_id<>oid
  OR NOT COALESCE(prior.snapshot_json->>'status' IN ('approved','partial_received'),false)
  OR c.snapshot_json IS DISTINCT FROM v.snapshot_json
  OR r.response_json->'replayed' IS DISTINCT FROM 'false'::jsonb
  OR (r.response_json-ARRAY['order','replayed']) IS DISTINCT FROM '{}'::jsonb
  OR ((r.response_json->'order')-'history') IS DISTINCT FROM (v.snapshot_json-'history')
 THEN RAISE EXCEPTION 'Purchase closing requires matching immutable revisions and actor-bound request receipt' USING ERRCODE='23514'; END IF;
 SELECT COUNT(*),SUM(quantity),SUM(received_quantity),SUM(closed_quantity) INTO row_count,qty,received,closed FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid;
 IF row_count NOT BETWEEN 1 AND 100 OR closed IS NULL OR closed<=0 OR qty<>received+closed
  OR jsonb_array_length(v.snapshot_json->'lines')<>row_count OR jsonb_array_length(prior.snapshot_json->'lines')<>row_count
  OR EXISTS(SELECT 1 FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid AND quantity<>received_quantity+closed_quantity)
 THEN RAISE EXCEPTION 'Purchase closing must cover all and only the remaining original lines' USING ERRCODE='23514'; END IF;
 expected:=jsonb_build_object('id',o.id,'revision',o.revision,'status','closed','orderNumber',o.order_number,'supplierId',o.supplier_id,'warehouseId',o.warehouse_id,
  'orderDate',o.order_date::text,'expectedDate',o.expected_date::text,'notes',o.notes,'closeReason',o.close_reason,'closedBy',(SELECT display_name FROM users WHERE id=o.closed_by_user_id),
  'quantity',qty::text,'receivedQuantity',received::text,'closedQuantity',closed::text,'remainingQuantity',(qty-received-closed)::text,
  'amountExcludingTax',(SELECT SUM(amount_excluding_tax)::text FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid),
  'taxAmount',(SELECT SUM(tax_amount)::text FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid),
  'amountIncludingTax',(SELECT SUM(amount_including_tax)::text FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid));
 IF NOT (v.snapshot_json @> expected) OR (v.snapshot_json->>'closedAt')::timestamptz IS DISTINCT FROM o.closed_at
  OR NOT (prior.snapshot_json @> (expected-ARRAY['revision','status','closeReason','closedBy','closedQuantity','remainingQuantity']))
  OR jsonb_typeof(v.snapshot_json->'receipts') IS DISTINCT FROM 'array' OR jsonb_typeof(prior.snapshot_json->'receipts') IS DISTINCT FROM 'array'
  OR (SELECT COALESCE(jsonb_agg(j-'createdBy' ORDER BY (j->>'id')::integer),'[]'::jsonb) FROM jsonb_array_elements(v.snapshot_json->'receipts') j)
    IS DISTINCT FROM (SELECT COALESCE(jsonb_agg(j-'createdBy' ORDER BY (j->>'id')::integer),'[]'::jsonb) FROM jsonb_array_elements(prior.snapshot_json->'receipts') j)
 THEN RAISE EXCEPTION 'Purchase closing snapshot must preserve original quantities money and receipts' USING ERRCODE='23514'; END IF;
 FOR l IN SELECT * FROM purchase_order_lines WHERE company_id=cid AND purchase_order_id=oid ORDER BY line_number LOOP
  expected:=jsonb_build_object('id',l.id,'lineNumber',l.line_number,'productId',l.product_id,'productCode',l.product_code,'productName',l.product_name,'unit',l.unit,
   'quantity',l.quantity::text,'receivedQuantity',l.received_quantity::text,'closedQuantity',l.closed_quantity::text,'remainingQuantity',(l.quantity-l.received_quantity-l.closed_quantity)::text,
   'unitPrice',l.unit_price::text,'taxRate',l.tax_rate::text,'amountExcludingTax',l.amount_excluding_tax::text,'taxAmount',l.tax_amount::text,'amountIncludingTax',l.amount_including_tax::text,'notes',l.notes);
  SELECT j INTO matched FROM jsonb_array_elements(v.snapshot_json->'lines') j WHERE j->>'id'=l.id::text;
  SELECT j INTO source_line FROM jsonb_array_elements(prior.snapshot_json->'lines') j WHERE j->>'id'=l.id::text;
  old_expected:=expected-ARRAY['closedQuantity','remainingQuantity'];
  IF matched IS NULL OR source_line IS NULL OR NOT(matched @> expected) OR NOT(source_line @> old_expected)
   OR (SELECT COUNT(*) FROM jsonb_array_elements(v.snapshot_json->'lines') j WHERE j->>'id'=l.id::text)<>1
   OR (SELECT COUNT(*) FROM jsonb_array_elements(prior.snapshot_json->'lines') j WHERE j->>'id'=l.id::text)<>1 THEN
   RAISE EXCEPTION 'Purchase closing line snapshot must preserve every original line exactly once' USING ERRCODE='23514';
  END IF;
 END LOOP;
 IF jsonb_typeof(r.response_json->'order'->'history') IS DISTINCT FROM 'array'
  OR jsonb_array_length(r.response_json->'order'->'history')<>(SELECT COUNT(*) FROM purchase_order_versions WHERE company_id=cid AND purchase_order_id=oid)
  OR (SELECT COUNT(DISTINCT j->>'revision') FROM jsonb_array_elements(r.response_json->'order'->'history') j)<>(SELECT COUNT(*) FROM purchase_order_versions WHERE company_id=cid AND purchase_order_id=oid) THEN
  RAISE EXCEPTION 'Purchase closing request must contain its complete revision history' USING ERRCODE='23514';
 END IF;
 FOR h IN SELECT value FROM jsonb_array_elements(r.response_json->'order'->'history') LOOP
  IF NOT EXISTS(SELECT 1 FROM purchase_order_versions pv JOIN users u ON u.id=pv.actor_user_id WHERE pv.company_id=cid AND pv.purchase_order_id=oid
   AND h->>'revision'=pv.revision::text AND h->>'action'=pv.action AND h->>'reason'=pv.reason AND h->>'actor'=u.display_name AND (h->>'createdAt')::timestamptz=pv.created_at) THEN
   RAISE EXCEPTION 'Purchase closing request revision metadata does not match immutable versions' USING ERRCODE='23514';
  END IF;
 END LOOP;
END $$;
CREATE FUNCTION zhixu_purchase_close_final_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='purchase_order_lines' THEN
  -- The single parent transition performs the expensive complete snapshot check.
  IF NOT EXISTS(SELECT 1 FROM purchase_orders o JOIN purchase_order_closures c ON c.purchase_order_id=o.id AND c.company_id=o.company_id
    WHERE o.id=NEW.purchase_order_id AND o.company_id=NEW.company_id AND o.status='closed' AND o.revision=c.closed_revision) THEN
   RAISE EXCEPTION 'Purchase closed line requires a complete parent closing' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='purchase_orders' THEN PERFORM zhixu_validate_purchase_close(NEW.company_id,NEW.id);
 ELSE PERFORM zhixu_validate_purchase_close(NEW.company_id,NEW.purchase_order_id); END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER purchase_orders_close_final AFTER UPDATE ON purchase_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_close_final_guard();
CREATE CONSTRAINT TRIGGER purchase_order_lines_close_final AFTER INSERT OR UPDATE ON purchase_order_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.closed_quantity<>0) EXECUTE FUNCTION zhixu_purchase_close_final_guard();
CREATE CONSTRAINT TRIGGER purchase_order_closures_final AFTER INSERT ON purchase_order_closures DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_close_final_guard();
CREATE CONSTRAINT TRIGGER purchase_versions_close_final AFTER INSERT ON purchase_order_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.action='close_remaining') EXECUTE FUNCTION zhixu_purchase_close_final_guard();
CREATE CONSTRAINT TRIGGER purchase_requests_close_final AFTER INSERT ON purchase_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.action='close_remaining') EXECUTE FUNCTION zhixu_purchase_close_final_guard();
