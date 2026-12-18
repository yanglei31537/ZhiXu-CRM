-- Separate migration ensures installations that already applied 0040 receive all guards.
CREATE FUNCTION zhixu_guard_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Transfer history cannot be deleted' USING ERRCODE='55000'; END IF;
  IF (to_jsonb(NEW)-ARRAY['reversal_document_id','reversal_reason','cancel_reason']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['reversal_document_id','reversal_reason','cancel_reason'])
    OR OLD.reversal_document_id IS NOT NULL OR OLD.cancel_reason IS NOT NULL
    OR NOT ((NEW.reversal_document_id IS NOT NULL AND NEW.cancel_reason IS NULL AND (SELECT status FROM inventory_documents WHERE id=OLD.document_id)='posted')
      OR (NEW.cancel_reason IS NOT NULL AND char_length(NEW.cancel_reason)>=4 AND NEW.reversal_document_id IS NULL AND (SELECT status FROM inventory_documents WHERE id=OLD.document_id)='draft'))
  THEN RAISE EXCEPTION 'Transfer snapshot is immutable' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_transfers_guard BEFORE UPDATE OR DELETE ON inventory_transfers FOR EACH ROW EXECUTE FUNCTION zhixu_guard_transfer();
CREATE TRIGGER inventory_transfers_no_truncate BEFORE TRUNCATE ON inventory_transfers FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_transfer_requests_immutable BEFORE UPDATE OR DELETE ON inventory_transfer_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_transfer_requests_no_truncate BEFORE TRUNCATE ON inventory_transfer_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_transfer_lines_no_truncate BEFORE TRUNCATE ON inventory_transfer_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_transfer_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_status text;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Transfer lines cannot be deleted' USING ERRCODE='55000'; END IF;
  SELECT d.status INTO parent_status FROM inventory_transfers t JOIN inventory_documents d ON d.id=t.document_id WHERE t.id=NEW.transfer_id;
  IF parent_status<>'draft' THEN RAISE EXCEPTION 'Posted transfer lines are immutable' USING ERRCODE='55000'; END IF;
  IF TG_OP='UPDATE' AND (OLD.source_movement_id IS NOT NULL
    OR (to_jsonb(NEW)-ARRAY['source_movement_id','target_movement_id','source_quantity_before','target_quantity_before','source_cost_before','target_cost_before','target_cost_after','valuation_rounding_difference'])
       IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['source_movement_id','target_movement_id','source_quantity_before','target_quantity_before','source_cost_before','target_cost_before','target_cost_after','valuation_rounding_difference']))
  THEN RAISE EXCEPTION 'Transfer line snapshot is immutable' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_transfer_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_transfer_lines FOR EACH ROW EXECUTE FUNCTION zhixu_guard_transfer_line();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_transfer_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE doc_id integer; relevant boolean; state text;
BEGIN
  IF TG_TABLE_NAME='inventory_documents' THEN doc_id:=OLD.id; ELSE doc_id:=OLD.document_id; END IF;
  SELECT EXISTS(SELECT 1 FROM inventory_transfers WHERE document_id=doc_id OR reversal_document_id=doc_id) INTO relevant;
  IF NOT relevant THEN RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END; END IF;
  IF TG_OP='DELETE' OR TG_TABLE_NAME='inventory_movements' THEN RAISE EXCEPTION 'Transfer stock history is immutable' USING ERRCODE='55000'; END IF;
  IF TG_TABLE_NAME='inventory_documents' THEN
    IF (to_jsonb(NEW)-ARRAY['status','approved_by_user_id','approved_at','revision','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','approved_by_user_id','approved_at','revision','updated_at'])
      OR NEW.revision<>OLD.revision+1 OR NOT (
        OLD.status='draft' AND NEW.status IN ('posted','cancelled') OR
        OLD.status='posted' AND NEW.status='posted' AND NEW.approved_by_user_id=OLD.approved_by_user_id AND NEW.approved_at=OLD.approved_at
        AND EXISTS(SELECT 1 FROM inventory_transfers WHERE document_id=OLD.id AND reversal_document_id IS NOT NULL))
    THEN RAISE EXCEPTION 'Invalid transfer stock lifecycle' USING ERRCODE='55000'; END IF;
  ELSE
    SELECT status INTO state FROM inventory_documents WHERE id=doc_id;
    IF state<>'draft' OR (to_jsonb(NEW)-ARRAY['unit_cost','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['unit_cost','updated_at'])
    THEN RAISE EXCEPTION 'Transfer stock line snapshot is immutable' USING ERRCODE='55000'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER transfer_documents_guard BEFORE UPDATE OR DELETE ON inventory_documents FOR EACH ROW EXECUTE FUNCTION zhixu_guard_transfer_stock();
CREATE TRIGGER transfer_document_lines_guard BEFORE UPDATE OR DELETE ON inventory_document_lines FOR EACH ROW EXECUTE FUNCTION zhixu_guard_transfer_stock();
CREATE TRIGGER transfer_movements_guard BEFORE UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION zhixu_guard_transfer_stock();
--> statement-breakpoint
CREATE FUNCTION zhixu_validate_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tid integer; t inventory_transfers%ROWTYPE; d inventory_documents%ROWTYPE; n integer;
BEGIN
  IF TG_TABLE_NAME='inventory_transfers' THEN tid:=NEW.id;
  ELSIF TG_TABLE_NAME='inventory_transfer_lines' THEN tid:=NEW.transfer_id;
  ELSIF TG_TABLE_NAME='inventory_documents' THEN SELECT id INTO tid FROM inventory_transfers WHERE document_id=NEW.id OR reversal_document_id=NEW.id;
  ELSE SELECT id INTO tid FROM inventory_transfers WHERE document_id=NEW.document_id OR reversal_document_id=NEW.document_id; END IF;
  IF tid IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO t FROM inventory_transfers WHERE id=tid;
  SELECT * INTO d FROM inventory_documents WHERE id=t.document_id AND company_id=t.company_id;
  SELECT COUNT(*) INTO n FROM inventory_transfer_lines WHERE transfer_id=tid;
  IF d.document_type<>'transfer' OR n<1 OR n>100 OR n<>(SELECT COUNT(*) FROM inventory_document_lines WHERE document_id=d.id)
    OR EXISTS(SELECT 1 FROM inventory_transfer_lines l JOIN inventory_document_lines i ON i.id=l.document_line_id
      WHERE l.transfer_id=tid AND (i.document_id<>d.id OR i.product_id<>l.product_id OR i.batch_number<>l.source_batch_number))
  THEN RAISE EXCEPTION 'Invalid transfer snapshot shape' USING ERRCODE='23514'; END IF;
  IF d.status='cancelled' AND (t.cancel_reason IS NULL OR char_length(t.cancel_reason)<4) THEN RAISE EXCEPTION 'Cancellation requires reason' USING ERRCODE='23514'; END IF;
  IF d.status<>'posted' THEN
    IF EXISTS(SELECT 1 FROM inventory_movements WHERE document_id=d.id) OR EXISTS(SELECT 1 FROM inventory_transfer_lines WHERE transfer_id=tid AND source_movement_id IS NOT NULL)
    THEN RAISE EXCEPTION 'Draft/cancelled transfer cannot move stock' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF (SELECT COUNT(*) FROM inventory_movements WHERE document_id=d.id)<>n*2 OR EXISTS(
    SELECT 1 FROM inventory_transfer_lines l JOIN inventory_document_lines i ON i.id=l.document_line_id
    LEFT JOIN inventory_movements o ON o.id=l.source_movement_id LEFT JOIN inventory_movements x ON x.id=l.target_movement_id
    WHERE l.transfer_id=tid AND (o.id IS NULL OR x.id IS NULL OR o.document_id<>d.id OR x.document_id<>d.id
      OR o.document_line_id<>i.id OR x.document_line_id<>i.id OR o.product_id<>l.product_id OR x.product_id<>l.product_id
      OR o.warehouse_id<>d.warehouse_id OR x.warehouse_id<>d.target_warehouse_id OR o.batch_number<>l.source_batch_number OR x.batch_number<>l.target_batch_number
      OR o.movement_type<>'transfer_out' OR x.movement_type<>'transfer_in' OR o.business_date<>d.business_date OR x.business_date<>d.business_date
      OR o.quantity_delta<>-i.quantity OR x.quantity_delta<>i.quantity OR o.unit_cost<>i.unit_cost OR x.unit_cost<>i.unit_cost
      OR l.source_quantity_before IS NULL OR l.target_quantity_before IS NULL OR l.source_cost_before IS NULL OR l.target_cost_before IS NULL OR l.target_cost_after IS NULL OR l.valuation_rounding_difference IS NULL
      OR l.source_quantity_before<i.quantity OR l.target_quantity_before<0 OR l.source_cost_before<>i.unit_cost OR l.target_cost_before<0
      OR l.target_cost_after<>ROUND((l.target_quantity_before*l.target_cost_before+i.quantity*i.unit_cost)/(l.target_quantity_before+i.quantity),6)
      OR l.valuation_rounding_difference<>l.target_quantity_before*l.target_cost_before+i.quantity*i.unit_cost-(l.target_quantity_before+i.quantity)*l.target_cost_after))
  THEN RAISE EXCEPTION 'Transfer must have equal and opposite quantity and cost postings' USING ERRCODE='23514'; END IF;
  IF t.reversal_document_id IS NOT NULL AND (
    NOT EXISTS(SELECT 1 FROM inventory_documents r WHERE r.id=t.reversal_document_id AND r.company_id=t.company_id AND r.status='posted' AND r.document_type='reversal' AND r.business_date>=d.business_date)
    OR (SELECT COUNT(*) FROM inventory_movements WHERE document_id=t.reversal_document_id)<>n*2
    OR EXISTS(SELECT 1 FROM inventory_movements original LEFT JOIN inventory_movements reverse ON reverse.reversal_of_id=original.id
      WHERE original.document_id=d.id AND (reverse.id IS NULL OR reverse.document_id<>t.reversal_document_id OR reverse.company_id<>t.company_id
        OR reverse.movement_type<>'reversal' OR reverse.quantity_delta<>-original.quantity_delta OR reverse.unit_cost<>original.unit_cost
        OR reverse.product_id<>original.product_id OR reverse.warehouse_id<>original.warehouse_id OR reverse.batch_number<>original.batch_number)))
  THEN RAISE EXCEPTION 'Reversal must preserve and negate original transfer movements' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER transfers_consistency AFTER INSERT OR UPDATE ON inventory_transfers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_transfer();
CREATE CONSTRAINT TRIGGER transfer_lines_consistency AFTER INSERT OR UPDATE ON inventory_transfer_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_transfer();
CREATE CONSTRAINT TRIGGER transfer_documents_consistency AFTER INSERT OR UPDATE ON inventory_documents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_transfer();
CREATE CONSTRAINT TRIGGER transfer_stock_lines_consistency AFTER INSERT OR UPDATE ON inventory_document_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_transfer();
CREATE CONSTRAINT TRIGGER transfer_movements_consistency AFTER INSERT ON inventory_movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_transfer();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_transfer_product_unit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF btrim(COALESCE(OLD.unit,'')) IS DISTINCT FROM btrim(COALESCE(NEW.unit,'')) AND EXISTS(SELECT 1 FROM inventory_transfer_lines WHERE company_id=OLD.company_id AND product_id=OLD.id)
  THEN RAISE EXCEPTION 'Referenced transfer product unit cannot be changed' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER transfer_product_unit_guard BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION zhixu_guard_transfer_product_unit();
