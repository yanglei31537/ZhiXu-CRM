-- Candidate: whole unused-material return; no legacy event is rewritten.
DO $$ BEGIN
 BEGIN
  LOCK TABLE production_work_orders,production_issues,production_issue_lines,production_completions,inventory_documents,inventory_document_lines,inventory_movements IN ACCESS EXCLUSIVE MODE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'Pause inventory/production posting and retry the production return upgrade' USING ERRCODE='P0057'; END;
END $$;
--> statement-breakpoint
ALTER TABLE production_work_orders DROP CONSTRAINT production_work_orders_status_check;
ALTER TABLE production_work_orders ADD CONSTRAINT production_work_orders_status_check CHECK(status IN('draft','approved','issued','completed','cancelled','returned'));
ALTER TABLE production_work_orders DROP CONSTRAINT production_work_orders_approval_check;
ALTER TABLE production_work_orders ADD CONSTRAINT production_work_orders_approval_check CHECK(status NOT IN('approved','issued','completed','returned') OR (approved_by_user_id IS NOT NULL AND approved_at IS NOT NULL));
ALTER TABLE production_work_order_revisions DROP CONSTRAINT production_work_order_revisions_action_check;
ALTER TABLE production_work_order_revisions ADD CONSTRAINT production_work_order_revisions_action_check CHECK(action IN('baseline','create_work_order','update_work_order_draft','copy_work_order','approve','issue','complete','cancel','return_all_and_close'));
ALTER TABLE inventory_documents DROP CONSTRAINT inventory_documents_type_check;
ALTER TABLE inventory_documents ADD CONSTRAINT inventory_documents_type_check CHECK(document_type IN('opening','purchase_receipt','sales_issue','purchase_return','sales_return','transfer','adjustment','reversal','production_issue','production_receipt','production_material_return'));
ALTER TABLE inventory_movements DROP CONSTRAINT inventory_movements_type_check;
ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movements_type_check CHECK(movement_type IN('opening','purchase_in','sales_out','purchase_return','sales_return','transfer_in','transfer_out','adjustment','reversal','production_out','production_in','production_material_return'));
ALTER TABLE inventory_movements DROP CONSTRAINT inventory_movements_direction_check;
ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movements_direction_check CHECK(
 (movement_type IN('opening','purchase_in','sales_return','transfer_in','production_in','production_material_return') AND quantity_delta>0)
 OR (movement_type IN('sales_out','purchase_return','transfer_out','production_out') AND quantity_delta<0)
 OR (movement_type IN('adjustment','reversal') AND quantity_delta<>0));
CREATE UNIQUE INDEX production_issue_lines_return_source_uidx ON production_issue_lines(id,company_id,work_order_id,product_id);
--> statement-breakpoint
CREATE TABLE production_material_returns (
 id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),work_order_id integer NOT NULL,source_issue_id integer NOT NULL,
 source_inventory_document_id integer NOT NULL,inventory_document_id integer NOT NULL,warehouse_id integer NOT NULL,
 source_revision integer NOT NULL,returned_revision integer NOT NULL,business_date date NOT NULL,reason text NOT NULL,
 confirm_all_unused boolean NOT NULL,material_cost numeric(42,12) NOT NULL,valuation_rounding_difference numeric(42,12) NOT NULL,
 actor_user_id integer NOT NULL REFERENCES users(id),actor_name text NOT NULL,request_id text NOT NULL,request_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),creation_transaction_id bigint NOT NULL DEFAULT txid_current(),
 CONSTRAINT production_material_returns_identity_check CHECK(source_revision>0 AND returned_revision=source_revision+1 AND confirm_all_unused IS TRUE AND char_length(btrim(reason)) BETWEEN 4 AND 500 AND char_length(btrim(actor_name))>0 AND request_id~'^[A-Za-z0-9_-]{8,100}$' AND request_hash~'^[a-f0-9]{64}$'),
 CONSTRAINT production_material_returns_cost_check CHECK(material_cost>=0),
 CONSTRAINT production_material_returns_work_fk FOREIGN KEY(work_order_id,company_id) REFERENCES production_work_orders(id,company_id),
 CONSTRAINT production_material_returns_issue_fk FOREIGN KEY(source_issue_id,work_order_id,source_inventory_document_id,company_id) REFERENCES production_issues(id,work_order_id,inventory_document_id,company_id),
 CONSTRAINT production_material_returns_doc_fk FOREIGN KEY(inventory_document_id,company_id) REFERENCES inventory_documents(id,company_id),
 CONSTRAINT production_material_returns_warehouse_fk FOREIGN KEY(warehouse_id,company_id) REFERENCES warehouses(id,company_id),
 CONSTRAINT production_material_returns_prior_fk FOREIGN KEY(work_order_id,company_id,source_revision) REFERENCES production_work_order_revisions(work_order_id,company_id,revision),
 CONSTRAINT production_material_returns_revision_fk FOREIGN KEY(work_order_id,company_id,returned_revision) REFERENCES production_work_order_revisions(work_order_id,company_id,revision) DEFERRABLE INITIALLY DEFERRED,
 CONSTRAINT production_material_returns_request_fk FOREIGN KEY(company_id,request_id) REFERENCES production_requests(company_id,request_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX production_material_returns_identity_uidx ON production_material_returns(id,company_id,work_order_id,inventory_document_id);
CREATE UNIQUE INDEX production_material_returns_work_uidx ON production_material_returns(work_order_id,company_id);
CREATE UNIQUE INDEX production_material_returns_issue_uidx ON production_material_returns(source_issue_id,company_id);
CREATE UNIQUE INDEX production_material_returns_doc_uidx ON production_material_returns(inventory_document_id,company_id);
CREATE UNIQUE INDEX production_material_returns_request_uidx ON production_material_returns(company_id,request_id);
CREATE TABLE production_material_return_lines (
 id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),return_id integer NOT NULL,work_order_id integer NOT NULL,
 issue_line_id integer NOT NULL,work_order_line_id integer NOT NULL,product_id integer NOT NULL,line_number integer NOT NULL,
 product_code text NOT NULL,product_name text NOT NULL,unit text NOT NULL,batch_number text NOT NULL,
 source_inventory_document_id integer NOT NULL,source_inventory_document_line_id integer NOT NULL,source_movement_id integer NOT NULL,
 inventory_document_id integer NOT NULL,inventory_document_line_id integer NOT NULL,movement_id integer NOT NULL,
 quantity numeric(20,6) NOT NULL,unit_cost numeric(20,6) NOT NULL,material_cost numeric(42,12) NOT NULL,
 balance_id integer NOT NULL,balance_revision_before integer NOT NULL,balance_quantity_before numeric(20,6) NOT NULL,balance_quantity_after numeric(20,6) NOT NULL,
 reserved_quantity numeric(20,6) NOT NULL,average_cost_before numeric(20,6) NOT NULL,average_cost_after numeric(20,6) NOT NULL,valuation_rounding_difference numeric(42,12) NOT NULL,
 CONSTRAINT production_material_return_lines_header_fk FOREIGN KEY(return_id,company_id,work_order_id,inventory_document_id) REFERENCES production_material_returns(id,company_id,work_order_id,inventory_document_id),
 CONSTRAINT production_material_return_lines_issue_fk FOREIGN KEY(issue_line_id,company_id,work_order_id,product_id) REFERENCES production_issue_lines(id,company_id,work_order_id,product_id),
 CONSTRAINT production_material_return_lines_work_fk FOREIGN KEY(work_order_line_id,work_order_id,company_id,product_id) REFERENCES production_work_order_lines(id,work_order_id,company_id,product_id),
 CONSTRAINT production_material_return_lines_source_doc_fk FOREIGN KEY(source_inventory_document_line_id,source_inventory_document_id,company_id,product_id) REFERENCES inventory_document_lines(id,document_id,company_id,product_id),
 CONSTRAINT production_material_return_lines_doc_fk FOREIGN KEY(inventory_document_line_id,inventory_document_id,company_id,product_id) REFERENCES inventory_document_lines(id,document_id,company_id,product_id),
 CONSTRAINT production_material_return_lines_source_movement_fk FOREIGN KEY(source_movement_id,company_id) REFERENCES inventory_movements(id,company_id),
 CONSTRAINT production_material_return_lines_movement_fk FOREIGN KEY(movement_id,company_id) REFERENCES inventory_movements(id,company_id),
 CONSTRAINT production_material_return_lines_balance_fk FOREIGN KEY(balance_id,company_id) REFERENCES inventory_balances(id,company_id),
 CONSTRAINT production_material_return_lines_cost_check CHECK(quantity>0 AND unit_cost>=0 AND material_cost=quantity*unit_cost AND line_number>0 AND char_length(btrim(unit))>0
  AND balance_revision_before>0 AND balance_quantity_before>=0 AND reserved_quantity>=0 AND average_cost_before>=0 AND average_cost_after>=0
  AND balance_quantity_after=balance_quantity_before+quantity
  AND average_cost_after=CASE WHEN balance_quantity_before=0 THEN unit_cost ELSE ROUND((balance_quantity_before*average_cost_before+material_cost)/balance_quantity_after,6) END
  AND valuation_rounding_difference=material_cost-(balance_quantity_after*average_cost_after-balance_quantity_before*average_cost_before))
);
CREATE UNIQUE INDEX production_material_return_lines_source_uidx ON production_material_return_lines(issue_line_id,company_id);
CREATE UNIQUE INDEX production_material_return_lines_line_uidx ON production_material_return_lines(return_id,line_number);
CREATE UNIQUE INDEX production_material_return_lines_doc_uidx ON production_material_return_lines(inventory_document_line_id,company_id);
CREATE UNIQUE INDEX production_material_return_lines_movement_uidx ON production_material_return_lines(movement_id,company_id);
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['production_material_returns','production_material_return_lines'] LOOP
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation()',t||'_immutable',t);
  EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation()',t||'_no_truncate',t);
 END LOOP;
END $$;
CREATE FUNCTION zhixu_production_return_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w production_work_orders%ROWTYPE; r production_material_returns%ROWTYPE;
BEGIN
 SELECT * INTO w FROM production_work_orders WHERE company_id=NEW.company_id AND id=NEW.work_order_id FOR UPDATE;
 IF w.id IS NULL OR w.status<>'issued' OR EXISTS(SELECT 1 FROM production_completions WHERE company_id=w.company_id AND work_order_id=w.id) THEN
  RAISE EXCEPTION 'Only an issued and never completed work order can return all unused materials' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='production_material_returns' THEN
  IF NEW.source_revision<>w.revision OR NEW.returned_revision<>w.revision+1 OR NEW.warehouse_id<>w.source_warehouse_id OR NEW.creation_transaction_id<>txid_current() THEN
   RAISE EXCEPTION 'Return must match the exact issued work-order revision and original warehouse' USING ERRCODE='23514'; END IF;
 ELSE
  SELECT * INTO r FROM production_material_returns WHERE id=NEW.return_id AND company_id=NEW.company_id;
  IF r.id IS NULL OR r.creation_transaction_id<>txid_current() THEN RAISE EXCEPTION 'Return lines cannot be appended after posting' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER production_material_return_insert_guard BEFORE INSERT ON production_material_returns FOR EACH ROW EXECUTE FUNCTION zhixu_production_return_insert_guard();
CREATE TRIGGER production_material_return_line_insert_guard BEFORE INSERT ON production_material_return_lines FOR EACH ROW EXECUTE FUNCTION zhixu_production_return_insert_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION zhixu_guard_production_work_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Production work orders cannot be deleted' USING ERRCODE='55000'; END IF;
 IF NEW.revision<>OLD.revision+1 OR NOT EXISTS(SELECT 1 FROM production_work_order_revisions WHERE work_order_id=OLD.id AND company_id=OLD.company_id AND revision=OLD.revision) THEN
  RAISE EXCEPTION 'Production changes require the complete previous immutable revision' USING ERRCODE='23514'; END IF;
 IF OLD.status='draft' AND NEW.status='draft' THEN
  IF OLD.approved_by_user_id IS NOT NULL OR OLD.approved_at IS NOT NULL OR NEW.approved_by_user_id IS NOT NULL OR NEW.approved_at IS NOT NULL
   OR EXISTS(SELECT 1 FROM production_issues WHERE work_order_id=OLD.id AND company_id=OLD.company_id)
   OR EXISTS(SELECT 1 FROM production_completions WHERE work_order_id=OLD.id AND company_id=OLD.company_id)
   OR (to_jsonb(NEW)-ARRAY['bom_id','bom_version','product_id','product_code','product_name','unit','quantity','bom_output_quantity','source_warehouse_id','target_warehouse_id','planned_date','notes','revision','updated_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['bom_id','bom_version','product_id','product_code','product_name','unit','quantity','bom_output_quantity','source_warehouse_id','target_warehouse_id','planned_date','notes','revision','updated_at']) THEN
   RAISE EXCEPTION 'Only a never-approved draft without inventory events may be edited' USING ERRCODE='23514'; END IF;
 ELSE
  IF NOT (OLD.status='draft' AND NEW.status IN('approved','cancelled') OR OLD.status='approved' AND NEW.status IN('issued','cancelled') OR OLD.status='issued' AND NEW.status IN('completed','returned'))
   OR (to_jsonb(NEW)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at'])
   OR (OLD.approved_by_user_id IS NOT NULL AND (NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id OR NEW.approved_at IS DISTINCT FROM OLD.approved_at)) THEN
   RAISE EXCEPTION 'Production snapshot or state transition is invalid' USING ERRCODE='55000'; END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- Validate a real production source, all inventory lines and exactly one movement per line.
CREATE FUNCTION zhixu_validate_production_stock(cid integer,did integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE d inventory_documents%ROWTYPE; w production_work_orders%ROWTYPE; i production_issues%ROWTYPE; c production_completions%ROWTYPE; r production_material_returns%ROWTYPE; n integer;
BEGIN
 SELECT * INTO d FROM inventory_documents WHERE id=did AND company_id=cid;
 IF NOT FOUND THEN RETURN; END IF;
 IF d.document_type NOT IN('production_issue','production_receipt','production_material_return') THEN
  IF d.reference_entity_type='production_work_order' OR EXISTS(SELECT 1 FROM production_issues WHERE inventory_document_id=did AND company_id=cid)
   OR EXISTS(SELECT 1 FROM production_completions WHERE inventory_document_id=did AND company_id=cid) OR EXISTS(SELECT 1 FROM production_material_returns WHERE inventory_document_id=did AND company_id=cid) THEN
   RAISE EXCEPTION 'Production source document type is inconsistent' USING ERRCODE='23514'; END IF;
  RETURN;
 END IF;
 IF d.document_type='production_issue' THEN
  SELECT * INTO i FROM production_issues WHERE inventory_document_id=did AND company_id=cid;
  SELECT * INTO w FROM production_work_orders WHERE id=i.work_order_id AND company_id=cid;
  SELECT count(*) INTO n FROM production_issue_lines WHERE issue_id=i.id AND company_id=cid;
  IF i.id IS NULL OR w.id IS NULL OR w.status NOT IN('issued','completed','returned') OR n<1 OR n>100 OR d.warehouse_id<>w.source_warehouse_id OR d.business_date<>i.business_date OR d.created_by_user_id<>i.created_by_user_id
   OR n<>(SELECT count(*) FROM production_work_order_lines WHERE work_order_id=w.id AND company_id=cid)
   OR i.material_cost<>(SELECT sum(material_cost) FROM production_issue_lines WHERE issue_id=i.id AND company_id=cid)
   OR EXISTS(SELECT 1 FROM production_issue_lines x JOIN production_work_order_lines wl ON wl.id=x.work_order_line_id AND wl.company_id=x.company_id
    JOIN inventory_document_lines dl ON dl.id=x.inventory_document_line_id AND dl.company_id=x.company_id
    WHERE x.issue_id=i.id AND (x.quantity<>wl.required_quantity OR x.product_id<>wl.product_id OR dl.document_id<>did OR dl.product_id<>x.product_id OR dl.quantity<>x.quantity OR dl.unit_cost<>x.unit_cost OR dl.batch_number<>x.batch_number OR dl.line_number<>wl.line_number
     OR (SELECT count(*) FROM inventory_movements m WHERE m.company_id=cid AND m.document_id=did AND m.document_line_id=dl.id AND m.warehouse_id=d.warehouse_id AND m.product_id=x.product_id AND m.batch_number=x.batch_number AND m.quantity_delta=-x.quantity AND m.unit_cost=x.unit_cost AND m.movement_type='production_out' AND m.business_date=d.business_date AND m.created_by_user_id=d.created_by_user_id AND m.reversal_of_id IS NULL)<>1)) THEN
   RAISE EXCEPTION 'Original production issue stock event is incomplete or inconsistent' USING ERRCODE='23514'; END IF;
 ELSIF d.document_type='production_receipt' THEN
  SELECT * INTO c FROM production_completions WHERE inventory_document_id=did AND company_id=cid;
  SELECT * INTO w FROM production_work_orders WHERE id=c.work_order_id AND company_id=cid;
  SELECT * INTO i FROM production_issues WHERE work_order_id=w.id AND company_id=cid; n:=1;
  IF c.id IS NULL OR w.id IS NULL OR i.id IS NULL OR w.status<>'completed' OR EXISTS(SELECT 1 FROM production_material_returns WHERE work_order_id=w.id AND company_id=cid)
   OR d.warehouse_id<>w.target_warehouse_id OR d.business_date<>c.business_date OR c.business_date<i.business_date OR d.created_by_user_id<>c.created_by_user_id
   OR c.quantity<>w.quantity OR c.material_cost<>i.material_cost OR c.unit_cost<>ROUND(i.material_cost/w.quantity,6)
   OR NOT EXISTS(SELECT 1 FROM inventory_document_lines dl WHERE dl.id=c.inventory_document_line_id AND dl.document_id=did AND dl.company_id=cid AND dl.product_id=w.product_id AND dl.quantity=c.quantity AND dl.unit_cost=c.unit_cost AND dl.batch_number=c.batch_number AND dl.line_number=1)
   OR (SELECT count(*) FROM inventory_movements m WHERE m.company_id=cid AND m.document_id=did AND m.document_line_id=c.inventory_document_line_id AND m.warehouse_id=d.warehouse_id AND m.product_id=w.product_id AND m.batch_number=c.batch_number AND m.quantity_delta=c.quantity AND m.unit_cost=c.unit_cost AND m.movement_type='production_in' AND m.business_date=d.business_date AND m.created_by_user_id=d.created_by_user_id AND m.reversal_of_id IS NULL)<>1 THEN
   RAISE EXCEPTION 'Production completion stock event is incomplete or inconsistent' USING ERRCODE='23514'; END IF;
 ELSE
  SELECT * INTO r FROM production_material_returns WHERE inventory_document_id=did AND company_id=cid;
  SELECT * INTO w FROM production_work_orders WHERE id=r.work_order_id AND company_id=cid;
  SELECT * INTO i FROM production_issues WHERE id=r.source_issue_id AND company_id=cid;
  SELECT count(*) INTO n FROM production_material_return_lines WHERE return_id=r.id AND company_id=cid;
  IF r.id IS NULL OR w.id IS NULL OR i.id IS NULL OR w.status<>'returned' OR w.revision<>r.returned_revision OR EXISTS(SELECT 1 FROM production_completions WHERE work_order_id=w.id AND company_id=cid)
   OR d.warehouse_id<>w.source_warehouse_id OR r.warehouse_id<>d.warehouse_id OR d.business_date<>r.business_date OR r.business_date<i.business_date OR d.business_date>(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
   OR d.created_by_user_id<>r.actor_user_id OR d.approved_by_user_id<>r.actor_user_id OR d.reason<>r.reason OR r.material_cost<>i.material_cost
   OR n<>(SELECT count(*) FROM production_issue_lines WHERE issue_id=i.id AND company_id=cid) OR n<1 OR n>100
   OR r.material_cost<>(SELECT sum(material_cost) FROM production_material_return_lines WHERE return_id=r.id AND company_id=cid)
   OR r.valuation_rounding_difference<>(SELECT sum(valuation_rounding_difference) FROM production_material_return_lines WHERE return_id=r.id AND company_id=cid)
   OR EXISTS(SELECT 1 FROM production_material_return_lines l JOIN production_issue_lines il ON il.id=l.issue_line_id AND il.company_id=l.company_id
    JOIN production_work_order_lines wl ON wl.id=l.work_order_line_id AND wl.company_id=l.company_id JOIN inventory_document_lines dl ON dl.id=l.inventory_document_line_id AND dl.company_id=l.company_id
    WHERE l.return_id=r.id AND (il.issue_id<>i.id OR l.work_order_id<>w.id OR l.work_order_line_id<>il.work_order_line_id OR l.product_id<>il.product_id OR l.quantity<>il.quantity OR l.unit_cost<>il.unit_cost OR l.material_cost<>il.material_cost OR l.batch_number<>il.batch_number
     OR l.product_code<>wl.product_code OR l.product_name<>wl.product_name OR l.unit<>wl.unit OR l.line_number<>wl.line_number
     OR l.source_inventory_document_id<>i.inventory_document_id OR l.source_inventory_document_line_id<>il.inventory_document_line_id
     OR dl.document_id<>did OR dl.product_id<>l.product_id OR dl.quantity<>l.quantity OR dl.unit_cost<>l.unit_cost OR dl.batch_number<>l.batch_number OR dl.line_number<>l.line_number
     OR NOT EXISTS(SELECT 1 FROM inventory_movements m WHERE m.id=l.source_movement_id AND m.company_id=cid AND m.document_id=i.inventory_document_id AND m.document_line_id=il.inventory_document_line_id AND m.quantity_delta=-l.quantity AND m.unit_cost=l.unit_cost AND m.movement_type='production_out' AND m.product_id=l.product_id AND m.batch_number=l.batch_number AND m.warehouse_id=r.warehouse_id)
     OR NOT EXISTS(SELECT 1 FROM inventory_movements m WHERE m.id=l.movement_id AND m.company_id=cid AND m.document_id=did AND m.document_line_id=dl.id AND m.quantity_delta=l.quantity AND m.unit_cost=l.unit_cost AND m.movement_type='production_material_return' AND m.product_id=l.product_id AND m.batch_number=l.batch_number AND m.warehouse_id=r.warehouse_id AND m.business_date=r.business_date AND m.created_by_user_id=r.actor_user_id AND m.reversal_of_id IS NULL))) THEN
   RAISE EXCEPTION 'Production return must restore every original material exactly once at original issued cost' USING ERRCODE='23514'; END IF;
 END IF;
 IF d.status<>'posted' OR d.reference_entity_type IS DISTINCT FROM 'production_work_order' OR d.reference_entity_id IS DISTINCT FROM w.id::text OR d.approved_by_user_id IS NULL OR d.approved_at IS NULL
  OR (SELECT count(*) FROM inventory_document_lines WHERE company_id=cid AND document_id=did)<>n OR (SELECT count(*) FROM inventory_movements WHERE company_id=cid AND document_id=did)<>n THEN
  RAISE EXCEPTION 'Production source requires a genuine complete posted inventory document' USING ERRCODE='23514'; END IF;
END $$;
-- Deliberately fail on corrupt legacy history rather than changing any old event.
DO $$ DECLARE d record; BEGIN
 FOR d IN SELECT company_id,id FROM inventory_documents WHERE document_type IN('production_issue','production_receipt') OR reference_entity_type='production_work_order'
  UNION SELECT company_id,inventory_document_id FROM production_issues UNION SELECT company_id,inventory_document_id FROM production_completions LOOP
  PERFORM zhixu_validate_production_stock(d.company_id,d.id);
 END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION zhixu_production_stock_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_doc inventory_documents%ROWTYPE; d inventory_documents%ROWTYPE; w production_work_orders%ROWTYPE;
BEGIN
 IF TG_OP<>'INSERT' THEN
  IF TG_TABLE_NAME='inventory_documents' THEN old_doc:=OLD; ELSE SELECT * INTO old_doc FROM inventory_documents WHERE id=OLD.document_id AND company_id=OLD.company_id; END IF;
  IF old_doc.document_type IN('production_issue','production_receipt','production_material_return') OR old_doc.reference_entity_type='production_work_order'
   OR EXISTS(SELECT 1 FROM production_issues WHERE inventory_document_id=old_doc.id AND company_id=old_doc.company_id)
   OR EXISTS(SELECT 1 FROM production_completions WHERE inventory_document_id=old_doc.id AND company_id=old_doc.company_id)
   OR EXISTS(SELECT 1 FROM production_material_returns WHERE inventory_document_id=old_doc.id AND company_id=old_doc.company_id) THEN
   RAISE EXCEPTION 'Original production stock history is immutable; do not alter or reassign events' USING ERRCODE='23514'; END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 IF TG_TABLE_NAME='inventory_documents' THEN d:=NEW; ELSE SELECT * INTO d FROM inventory_documents WHERE id=NEW.document_id AND company_id=NEW.company_id; END IF;
 IF TG_TABLE_NAME='inventory_movements' THEN
  IF NEW.reversal_of_id IS NOT NULL AND EXISTS(SELECT 1 FROM inventory_movements m JOIN inventory_documents x ON x.id=m.document_id AND x.company_id=m.company_id
   WHERE m.id=NEW.reversal_of_id AND m.company_id=NEW.company_id AND x.document_type IN('production_issue','production_receipt','production_material_return')) THEN
   RAISE EXCEPTION 'Production history requires its explicit full material return workflow' USING ERRCODE='23514'; END IF;
 END IF;
 IF d.document_type IN('production_issue','production_receipt','production_material_return') OR d.reference_entity_type='production_work_order' THEN
  IF TG_OP<>'INSERT' OR d.reference_entity_type IS DISTINCT FROM 'production_work_order' OR d.reference_entity_id IS NULL OR d.reference_entity_id!~'^[1-9][0-9]{0,9}$' THEN
   RAISE EXCEPTION 'Invalid production stock source identity' USING ERRCODE='23514'; END IF;
  SELECT * INTO w FROM production_work_orders WHERE id=d.reference_entity_id::bigint AND company_id=d.company_id FOR UPDATE;
  IF w.id IS NULL OR NOT (d.document_type='production_issue' AND w.status='approved' OR d.document_type IN('production_receipt','production_material_return') AND w.status='issued') THEN
   RAISE EXCEPTION 'Cannot append stock events to an already posted production source' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER production_stock_documents_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_documents FOR EACH ROW EXECUTE FUNCTION zhixu_production_stock_guard();
CREATE TRIGGER production_stock_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_document_lines FOR EACH ROW EXECUTE FUNCTION zhixu_production_stock_guard();
CREATE TRIGGER production_stock_movements_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION zhixu_production_stock_guard();
CREATE FUNCTION zhixu_production_stock_final() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE did integer;
BEGIN
 IF TG_TABLE_NAME='inventory_documents' THEN did:=NEW.id; ELSE did:=NEW.inventory_document_id; END IF;
 PERFORM zhixu_validate_production_stock(NEW.company_id,did); RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER production_stock_document_final AFTER INSERT ON inventory_documents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_stock_final();
CREATE CONSTRAINT TRIGGER production_stock_issue_final AFTER INSERT ON production_issues DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_stock_final();
CREATE CONSTRAINT TRIGGER production_stock_completion_final AFTER INSERT ON production_completions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_stock_final();
CREATE CONSTRAINT TRIGGER production_stock_return_final AFTER INSERT ON production_material_returns DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_stock_final();
CREATE FUNCTION zhixu_production_stock_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM production_issues) OR EXISTS(SELECT 1 FROM production_completions) OR EXISTS(SELECT 1 FROM production_material_returns) THEN
  RAISE EXCEPTION 'Production source stock documents lines and movements cannot be truncated' USING ERRCODE='23514'; END IF; RETURN NULL;
END $$;
CREATE TRIGGER production_stock_documents_no_truncate BEFORE TRUNCATE ON inventory_documents FOR EACH STATEMENT EXECUTE FUNCTION zhixu_production_stock_no_truncate();
CREATE TRIGGER production_stock_lines_no_truncate BEFORE TRUNCATE ON inventory_document_lines FOR EACH STATEMENT EXECUTE FUNCTION zhixu_production_stock_no_truncate();
CREATE TRIGGER production_stock_movements_no_truncate BEFORE TRUNCATE ON inventory_movements FOR EACH STATEMENT EXECUTE FUNCTION zhixu_production_stock_no_truncate();
--> statement-breakpoint
CREATE FUNCTION zhixu_production_return_final_check(cid integer,wid integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE w production_work_orders%ROWTYPE; r production_material_returns%ROWTYPE; i production_issues%ROWTYPE; v production_work_order_revisions%ROWTYPE; prev production_work_order_revisions%ROWTYPE;
 receipt production_requests%ROWTYPE; l production_material_return_lines%ROWTYPE; s jsonb; j jsonb; expected jsonb; h jsonb;
BEGIN
 SELECT * INTO w FROM production_work_orders WHERE id=wid AND company_id=cid;
 SELECT * INTO r FROM production_material_returns WHERE work_order_id=wid AND company_id=cid;
 IF w.status<>'returned' THEN IF r.id IS NOT NULL THEN RAISE EXCEPTION 'Material return requires the terminal returned work-order state' USING ERRCODE='23514'; END IF; RETURN; END IF;
 SELECT * INTO i FROM production_issues WHERE work_order_id=wid AND company_id=cid;
 SELECT * INTO v FROM production_work_order_revisions WHERE work_order_id=wid AND company_id=cid AND revision=w.revision;
 SELECT * INTO prev FROM production_work_order_revisions WHERE work_order_id=wid AND company_id=cid AND revision=w.revision-1;
 SELECT * INTO receipt FROM production_requests WHERE company_id=cid AND request_id=r.request_id;
 IF r.id IS NULL OR i.id IS NULL OR v.id IS NULL OR prev.id IS NULL OR receipt.id IS NULL OR r.returned_revision<>w.revision
  OR r.material_cost<>i.material_cost OR r.source_issue_id<>i.id OR EXISTS(SELECT 1 FROM production_completions WHERE work_order_id=wid AND company_id=cid)
  OR v.action<>'return_all_and_close' OR v.actor_user_id<>r.actor_user_id OR v.request_id<>r.request_id OR v.reason<>r.reason
  OR prev.snapshot_json->>'status' IS DISTINCT FROM 'issued' OR receipt.actor_user_id<>r.actor_user_id OR receipt.request_hash<>r.request_hash
  OR receipt.response_json->'replayed' IS DISTINCT FROM 'false'::jsonb OR (receipt.response_json-ARRAY['workOrder','replayed']) IS DISTINCT FROM '{}'::jsonb
  OR ((receipt.response_json->'workOrder')-'history') IS DISTINCT FROM (v.snapshot_json-'history') THEN
  RAISE EXCEPTION 'Returned work order requires exact full revisions and an actor-bound immutable receipt' USING ERRCODE='23514'; END IF;
 s:=v.snapshot_json; j:=s->'materialReturn';
 expected:=jsonb_build_object('id',w.id,'revision',w.revision,'status','returned','materialCost',i.material_cost::text,'returnedMaterialCost',i.material_cost::text,'workInProgressCost','0','completion',NULL);
 -- Current read model returns a SQL numeric CASE zero without forced scale.
 IF NOT COALESCE(s @> (expected-'workInProgressCost'),false) OR (s->>'workInProgressCost')::numeric IS DISTINCT FROM 0
  OR NOT COALESCE(j @> jsonb_build_object('id',r.id,'sourceIssueId',r.source_issue_id,'inventoryDocumentId',r.inventory_document_id,'businessDate',r.business_date::text,
   'reason',r.reason,'confirmAllUnused',true,'materialCost',r.material_cost::text,'valuationRoundingDifference',r.valuation_rounding_difference::text,'createdBy',r.actor_name,
   'documentNumber',(SELECT document_number FROM inventory_documents WHERE id=r.inventory_document_id AND company_id=cid)),false)
  OR (j->>'createdAt')::timestamptz IS DISTINCT FROM r.created_at OR jsonb_typeof(j->'lines') IS DISTINCT FROM 'array'
  OR jsonb_array_length(j->'lines')<>(SELECT count(*) FROM production_material_return_lines WHERE return_id=r.id AND company_id=cid)
  OR NOT COALESCE(s->'issue' @> jsonb_build_object('id',i.id,'inventoryDocumentId',i.inventory_document_id,'businessDate',i.business_date::text,'materialCost',i.material_cost::text),false)
  OR jsonb_typeof(s->'issue'->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(s->'issue'->'lines')<>jsonb_array_length(j->'lines') THEN
  RAISE EXCEPTION 'Return revision must preserve the original material cost and exact return posting' USING ERRCODE='23514'; END IF;
 FOR l IN SELECT * FROM production_material_return_lines WHERE return_id=r.id AND company_id=cid ORDER BY line_number LOOP
  expected:=jsonb_build_object('id',l.id,'issueLineId',l.issue_line_id,'workOrderLineId',l.work_order_line_id,'productId',l.product_id,'productCode',l.product_code,'productName',l.product_name,'unit',l.unit,
   'batchNumber',l.batch_number,'quantity',l.quantity::text,'unitCost',l.unit_cost::text,'materialCost',l.material_cost::text,'sourceInventoryDocumentId',l.source_inventory_document_id,
   'sourceInventoryDocumentLineId',l.source_inventory_document_line_id,'sourceMovementId',l.source_movement_id,'inventoryDocumentLineId',l.inventory_document_line_id,'movementId',l.movement_id,
   'balanceQuantityBefore',l.balance_quantity_before::text,'balanceQuantityAfter',l.balance_quantity_after::text,'averageCostBefore',l.average_cost_before::text,'averageCostAfter',l.average_cost_after::text,'valuationRoundingDifference',l.valuation_rounding_difference::text);
  IF (SELECT count(*) FROM jsonb_array_elements(j->'lines') x WHERE x @> expected)<>1 OR (SELECT count(*) FROM jsonb_array_elements(j->'lines') x WHERE x->>'id'=l.id::text)<>1
   OR (SELECT count(*) FROM jsonb_array_elements(s->'issue'->'lines') x WHERE x @> jsonb_build_object('id',l.issue_line_id,'workOrderLineId',l.work_order_line_id,'productId',l.product_id,'batchNumber',l.batch_number,'quantity',l.quantity::text,'unitCost',l.unit_cost::text,'materialCost',l.material_cost::text,'inventoryDocumentLineId',l.source_inventory_document_line_id,'movementId',l.source_movement_id))<>1
   OR NOT EXISTS(SELECT 1 FROM inventory_balances b WHERE b.id=l.balance_id AND b.company_id=cid AND b.warehouse_id=r.warehouse_id AND b.product_id=l.product_id AND b.batch_number=l.batch_number
     AND b.revision=l.balance_revision_before+1 AND b.quantity_on_hand=l.balance_quantity_after AND b.quantity_reserved=l.reserved_quantity AND b.average_cost=l.average_cost_after) THEN
   RAISE EXCEPTION 'Return version must match every source line and the actual resulting stock balance exactly once' USING ERRCODE='23514'; END IF;
 END LOOP;
 IF jsonb_typeof(receipt.response_json->'workOrder'->'history') IS DISTINCT FROM 'array'
  OR jsonb_array_length(receipt.response_json->'workOrder'->'history')<>(SELECT count(*) FROM production_work_order_revisions WHERE work_order_id=wid AND company_id=cid)
  OR (SELECT count(DISTINCT x->>'revision') FROM jsonb_array_elements(receipt.response_json->'workOrder'->'history') x)<>(SELECT count(*) FROM production_work_order_revisions WHERE work_order_id=wid AND company_id=cid) THEN
  RAISE EXCEPTION 'Return receipt must contain the complete distinct revision history' USING ERRCODE='23514'; END IF;
 FOR h IN SELECT value FROM jsonb_array_elements(receipt.response_json->'workOrder'->'history') LOOP
  IF NOT EXISTS(SELECT 1 FROM production_work_order_revisions x JOIN users u ON u.id=x.actor_user_id WHERE x.company_id=cid AND x.work_order_id=wid
    AND h->>'revision'=x.revision::text AND h->>'action'=x.action AND h->>'reason'=x.reason AND h->>'actor'=u.display_name AND (h->>'createdAt')::timestamptz=x.created_at) THEN
   RAISE EXCEPTION 'Return receipt history differs from actual revisions' USING ERRCODE='23514'; END IF;
 END LOOP;
 PERFORM zhixu_validate_production_stock(cid,r.inventory_document_id);
END $$;
CREATE FUNCTION zhixu_production_return_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='production_work_orders' THEN PERFORM zhixu_production_return_final_check(NEW.company_id,NEW.id);
 ELSIF TG_TABLE_NAME='production_requests' THEN PERFORM zhixu_production_return_final_check(NEW.company_id,(NEW.response_json->'workOrder'->>'id')::integer);
 ELSE PERFORM zhixu_production_return_final_check(NEW.company_id,NEW.work_order_id); END IF; RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER production_return_work_final AFTER UPDATE ON production_work_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_return_final();
CREATE CONSTRAINT TRIGGER production_return_header_final AFTER INSERT ON production_material_returns DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_return_final();
CREATE CONSTRAINT TRIGGER production_return_revision_final AFTER INSERT ON production_work_order_revisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.action='return_all_and_close') EXECUTE FUNCTION zhixu_production_return_final();
CREATE CONSTRAINT TRIGGER production_return_receipt_final AFTER INSERT ON production_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.response_json->'workOrder'->>'status'='returned') EXECUTE FUNCTION zhixu_production_return_final();
CREATE FUNCTION zhixu_production_return_evidence_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w production_work_orders%ROWTYPE; r production_material_returns%ROWTYPE; wid integer;
BEGIN
 IF TG_TABLE_NAME='production_work_order_revisions' THEN wid:=NEW.work_order_id;
 ELSE IF NEW.response_json->'workOrder'->>'id' IS NULL THEN RETURN NEW; END IF; wid:=(NEW.response_json->'workOrder'->>'id')::integer; END IF;
 SELECT * INTO w FROM production_work_orders WHERE id=wid AND company_id=NEW.company_id FOR UPDATE;
 IF w.status='returned' THEN
  SELECT * INTO r FROM production_material_returns WHERE work_order_id=wid AND company_id=NEW.company_id;
  IF r.id IS NULL OR r.creation_transaction_id<>txid_current() OR NEW.request_id<>r.request_id OR NEW.actor_user_id<>r.actor_user_id THEN
   RAISE EXCEPTION 'Returned production evidence cannot receive later fake revisions or receipts' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='production_work_order_revisions' THEN
   IF NEW.action<>'return_all_and_close' OR NEW.revision<>r.returned_revision THEN RAISE EXCEPTION 'Only the exact returning revision may be appended' USING ERRCODE='23514'; END IF;
  END IF;
 END IF; RETURN NEW;
END $$;
CREATE TRIGGER production_return_version_insert_guard BEFORE INSERT ON production_work_order_revisions FOR EACH ROW EXECUTE FUNCTION zhixu_production_return_evidence_insert_guard();
CREATE TRIGGER production_return_request_insert_guard BEFORE INSERT ON production_requests FOR EACH ROW EXECUTE FUNCTION zhixu_production_return_evidence_insert_guard();
