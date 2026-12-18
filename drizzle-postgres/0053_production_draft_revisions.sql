-- Compatibility repair for the exact early 0039 hash: its original 285 lines
-- created tables but omitted every production guard. Unknown partial drift fails closed.
DO $repair_0039$
DECLARE present integer; matched integer;
BEGIN
 SELECT count(*) INTO present FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname LIKE 'production%' AND NOT t.tgisinternal;
 SELECT count(*) INTO matched FROM (VALUES
('production_boms_guard','production_boms','zhixu_guard_production_bom',27,false),
 ('production_boms_no_truncate','production_boms','system_management_reject_append_only_mutation',34,false),
 ('production_bom_lines_immutable','production_bom_lines','system_management_reject_append_only_mutation',27,false),
 ('production_bom_lines_no_truncate','production_bom_lines','system_management_reject_append_only_mutation',34,false),
 ('production_bom_shape','production_boms','zhixu_validate_production_bom',21,true),
 ('production_bom_line_shape','production_bom_lines','zhixu_validate_production_bom',5,true),
 ('production_work_order_guard','production_work_orders','zhixu_guard_production_work_order',27,false),
 ('production_work_order_no_truncate','production_work_orders','system_management_reject_append_only_mutation',34,false),
 ('production_work_lines_immutable','production_work_order_lines','system_management_reject_append_only_mutation',27,false),
 ('production_work_lines_no_truncate','production_work_order_lines','system_management_reject_append_only_mutation',34,false),
 ('production_issues_immutable','production_issues','system_management_reject_append_only_mutation',27,false),
 ('production_issues_no_truncate','production_issues','system_management_reject_append_only_mutation',34,false),
 ('production_issue_lines_immutable','production_issue_lines','system_management_reject_append_only_mutation',27,false),
 ('production_issue_lines_no_truncate','production_issue_lines','system_management_reject_append_only_mutation',34,false),
 ('production_completions_immutable','production_completions','system_management_reject_append_only_mutation',27,false),
 ('production_completions_no_truncate','production_completions','system_management_reject_append_only_mutation',34,false),
 ('production_work_order_consistency','production_work_orders','zhixu_validate_production_work_order',21,true),
 ('production_work_line_consistency','production_work_order_lines','zhixu_validate_production_work_order',5,true),
 ('production_issue_consistency','production_issues','zhixu_validate_production_work_order',5,true),
 ('production_issue_line_consistency','production_issue_lines','zhixu_validate_production_work_order',5,true),
 ('production_completion_consistency','production_completions','zhixu_validate_production_work_order',5,true)
 ) e(trigger_name,table_name,function_name,event_bits,deferred) JOIN pg_class c ON c.relname=e.table_name JOIN pg_namespace n ON n.oid=c.relnamespace AND n.nspname='public'
 JOIN pg_trigger t ON t.tgrelid=c.oid AND t.tgname=e.trigger_name AND NOT t.tgisinternal AND t.tgenabled<>'D'
 JOIN pg_proc p ON p.oid=t.tgfoid AND p.proname=e.function_name AND p.pronamespace='public'::regnamespace
 WHERE t.tgtype=e.event_bits AND t.tgdeferrable=e.deferred AND t.tginitdeferred=e.deferred;
 IF present=0 AND EXISTS(SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash='75f0d0b714ae9f95ab3c75f55b974d759a8d2e36f7abe3fdfde366b904dbaf2f') THEN
  EXECUTE $old_guard_definitions$
CREATE FUNCTION zhixu_guard_production_bom() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'BOM versions cannot be deleted' USING ERRCODE='55000'; END IF;
  IF OLD.status<>'active' OR NEW.status<>'archived' OR NEW.revision<>OLD.revision+1
    OR (to_jsonb(NEW)-ARRAY['status','revision','archived_by_user_id','archived_at','archive_reason']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','revision','archived_by_user_id','archived_at','archive_reason'])
  THEN RAISE EXCEPTION 'BOM snapshot is immutable; create a new version' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER production_boms_guard BEFORE UPDATE OR DELETE ON production_boms FOR EACH ROW EXECUTE FUNCTION zhixu_guard_production_bom();
CREATE TRIGGER production_boms_no_truncate BEFORE TRUNCATE ON production_boms FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_bom_lines_immutable BEFORE UPDATE OR DELETE ON production_bom_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_bom_lines_no_truncate BEFORE TRUNCATE ON production_bom_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE FUNCTION zhixu_validate_production_bom() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b production_boms%ROWTYPE; target_id integer; line_count integer; cyclic boolean;
BEGIN
  target_id:=CASE WHEN TG_TABLE_NAME='production_boms' THEN (to_jsonb(NEW)->>'id')::integer ELSE (to_jsonb(NEW)->>'bom_id')::integer END;
  SELECT * INTO b FROM production_boms WHERE id=target_id;
  SELECT COUNT(*) INTO line_count FROM production_bom_lines WHERE bom_id=b.id AND company_id=b.company_id;
  IF line_count<1 OR line_count>100 OR EXISTS(SELECT 1 FROM production_bom_lines WHERE bom_id=b.id AND product_id=b.product_id)
  THEN RAISE EXCEPTION 'BOM needs 1-100 distinct non-self material lines' USING ERRCODE='23514'; END IF;
  IF b.status='active' THEN
    WITH RECURSIVE reach(id) AS (
      SELECT product_id FROM production_bom_lines WHERE bom_id=b.id AND company_id=b.company_id
      UNION SELECT l.product_id FROM reach r JOIN production_boms x ON x.product_id=r.id AND x.company_id=b.company_id AND x.status='active'
        JOIN production_bom_lines l ON l.bom_id=x.id AND l.company_id=x.company_id
    ) SELECT EXISTS(SELECT 1 FROM reach WHERE id=b.product_id) INTO cyclic;
    IF cyclic THEN RAISE EXCEPTION 'Active BOM graph is cyclic' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END; $$;
CREATE CONSTRAINT TRIGGER production_bom_shape AFTER INSERT OR UPDATE ON production_boms DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_bom();
CREATE CONSTRAINT TRIGGER production_bom_line_shape AFTER INSERT ON production_bom_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_bom();
CREATE FUNCTION zhixu_guard_production_work_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Production work orders cannot be deleted' USING ERRCODE='55000'; END IF;
  IF NEW.revision<>OLD.revision+1 OR NOT (
    OLD.status='draft' AND NEW.status IN ('approved','cancelled') OR
    OLD.status='approved' AND NEW.status IN ('issued','cancelled') OR
    OLD.status='issued' AND NEW.status='completed')
    OR (to_jsonb(NEW)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at'])
    OR (OLD.approved_by_user_id IS NOT NULL AND (NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id OR NEW.approved_at IS DISTINCT FROM OLD.approved_at))
  THEN RAISE EXCEPTION 'Production snapshot or state transition is invalid' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER production_work_order_guard BEFORE UPDATE OR DELETE ON production_work_orders FOR EACH ROW EXECUTE FUNCTION zhixu_guard_production_work_order();
CREATE TRIGGER production_work_order_no_truncate BEFORE TRUNCATE ON production_work_orders FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_work_lines_immutable BEFORE UPDATE OR DELETE ON production_work_order_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_work_lines_no_truncate BEFORE TRUNCATE ON production_work_order_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issues_immutable BEFORE UPDATE OR DELETE ON production_issues FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issues_no_truncate BEFORE TRUNCATE ON production_issues FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issue_lines_immutable BEFORE UPDATE OR DELETE ON production_issue_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issue_lines_no_truncate BEFORE TRUNCATE ON production_issue_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_completions_immutable BEFORE UPDATE OR DELETE ON production_completions FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_completions_no_truncate BEFORE TRUNCATE ON production_completions FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE FUNCTION zhixu_validate_production_work_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w production_work_orders%ROWTYPE; i production_issues%ROWTYPE; c production_completions%ROWTYPE;
  target_id integer; material_count integer; issued_count integer; material_total numeric;
BEGIN
  target_id:=CASE WHEN TG_TABLE_NAME='production_work_orders' THEN (to_jsonb(NEW)->>'id')::integer ELSE (to_jsonb(NEW)->>'work_order_id')::integer END;
  SELECT * INTO w FROM production_work_orders WHERE id=target_id;
  SELECT * INTO i FROM production_issues WHERE work_order_id=w.id AND company_id=w.company_id;
  SELECT * INTO c FROM production_completions WHERE work_order_id=w.id AND company_id=w.company_id;
  SELECT COUNT(*) INTO material_count FROM production_work_order_lines WHERE work_order_id=w.id AND company_id=w.company_id;
  IF material_count<1 OR material_count>100 OR EXISTS(SELECT 1 FROM production_work_order_lines l JOIN production_bom_lines b ON b.id=l.bom_line_id AND b.company_id=l.company_id
      WHERE l.work_order_id=w.id AND (l.required_quantity*w.bom_output_quantity<>w.quantity*l.bom_quantity OR l.bom_quantity<>b.quantity OR l.unit<>b.unit OR l.product_id=w.product_id))
  THEN RAISE EXCEPTION 'Production requirements differ from immutable BOM snapshot' USING ERRCODE='23514'; END IF;
  IF (w.status IN ('draft','approved','cancelled') AND (i.id IS NOT NULL OR c.id IS NOT NULL)) OR
     (w.status='issued' AND (i.id IS NULL OR c.id IS NOT NULL)) OR
     (w.status='completed' AND (i.id IS NULL OR c.id IS NULL))
  THEN RAISE EXCEPTION 'Production state must match actual posted inventory' USING ERRCODE='23514'; END IF;
  IF i.id IS NOT NULL THEN
    SELECT COUNT(*),COALESCE(SUM(material_cost),0) INTO issued_count,material_total FROM production_issue_lines WHERE issue_id=i.id AND company_id=i.company_id;
    IF issued_count<>material_count OR material_total<>i.material_cost OR EXISTS(
      SELECT 1 FROM production_issue_lines x JOIN production_work_order_lines l ON l.id=x.work_order_line_id AND l.company_id=x.company_id
      JOIN inventory_document_lines d ON d.id=x.inventory_document_line_id AND d.company_id=x.company_id
      WHERE x.issue_id=i.id AND (x.quantity<>l.required_quantity OR x.quantity<>d.quantity OR x.unit_cost<>d.unit_cost OR x.batch_number<>d.batch_number))
      OR NOT EXISTS(SELECT 1 FROM inventory_documents d WHERE d.id=i.inventory_document_id AND d.company_id=w.company_id AND d.status='posted' AND d.document_type='production_issue' AND d.warehouse_id=w.source_warehouse_id AND d.business_date=i.business_date)
    THEN RAISE EXCEPTION 'Production issue requires all materials with exact posted cost' USING ERRCODE='23514'; END IF;
  END IF;
  IF c.id IS NOT NULL AND (c.quantity<>w.quantity OR c.material_cost<>i.material_cost OR c.unit_cost<>ROUND(i.material_cost/w.quantity,6) OR c.business_date<i.business_date
      OR NOT EXISTS(SELECT 1 FROM inventory_documents d JOIN inventory_document_lines l ON l.document_id=d.id AND l.company_id=d.company_id
       WHERE d.id=c.inventory_document_id AND d.company_id=w.company_id AND d.status='posted' AND d.document_type='production_receipt' AND d.warehouse_id=w.target_warehouse_id
       AND d.business_date=c.business_date AND l.id=c.inventory_document_line_id AND l.quantity=c.quantity AND l.unit_cost=c.unit_cost AND l.batch_number=c.batch_number))
  THEN RAISE EXCEPTION 'Production completion must capitalize actual issued material cost' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE CONSTRAINT TRIGGER production_work_order_consistency AFTER INSERT OR UPDATE ON production_work_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_work_line_consistency AFTER INSERT ON production_work_order_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_issue_consistency AFTER INSERT ON production_issues DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_issue_line_consistency AFTER INSERT ON production_issue_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_completion_consistency AFTER INSERT ON production_completions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();

$old_guard_definitions$;
 ELSIF matched<>21 THEN
  RAISE EXCEPTION 'Production schema has unknown or partial guard drift; refusing an incomplete upgrade' USING ERRCODE='23514';
 END IF;
END $repair_0039$;
--> statement-breakpoint
-- Validate existing rows without rewriting or deleting any original business data.
DO $validate_existing_boms$
DECLARE b production_boms%ROWTYPE; target_id integer; line_count integer; cyclic boolean;
BEGIN
 FOR b IN SELECT * FROM production_boms LOOP
  SELECT COUNT(*) INTO line_count FROM production_bom_lines WHERE bom_id=b.id AND company_id=b.company_id;
  IF line_count<1 OR line_count>100 OR EXISTS(SELECT 1 FROM production_bom_lines WHERE bom_id=b.id AND product_id=b.product_id)
  THEN RAISE EXCEPTION 'BOM needs 1-100 distinct non-self material lines' USING ERRCODE='23514'; END IF;
  IF b.status='active' THEN
    WITH RECURSIVE reach(id) AS (
      SELECT product_id FROM production_bom_lines WHERE bom_id=b.id AND company_id=b.company_id
      UNION SELECT l.product_id FROM reach r JOIN production_boms x ON x.product_id=r.id AND x.company_id=b.company_id AND x.status='active'
        JOIN production_bom_lines l ON l.bom_id=x.id AND l.company_id=x.company_id
    ) SELECT EXISTS(SELECT 1 FROM reach WHERE id=b.product_id) INTO cyclic;
    IF cyclic THEN RAISE EXCEPTION 'Active BOM graph is cyclic' USING ERRCODE='23514'; END IF;
  END IF;
 END LOOP;
END; $validate_existing_boms$;
--> statement-breakpoint
DO $validate_existing_work$
DECLARE w production_work_orders%ROWTYPE; i production_issues%ROWTYPE; c production_completions%ROWTYPE;
  target_id integer; material_count integer; issued_count integer; material_total numeric;
BEGIN
 FOR w IN SELECT * FROM production_work_orders LOOP
  SELECT * INTO i FROM production_issues WHERE work_order_id=w.id AND company_id=w.company_id;
  SELECT * INTO c FROM production_completions WHERE work_order_id=w.id AND company_id=w.company_id;
  SELECT COUNT(*) INTO material_count FROM production_work_order_lines WHERE work_order_id=w.id AND company_id=w.company_id;
  IF material_count<1 OR material_count>100 OR material_count<>(SELECT count(*) FROM production_bom_lines WHERE bom_id=w.bom_id AND company_id=w.company_id) OR EXISTS(SELECT 1 FROM production_work_order_lines l JOIN production_bom_lines b ON b.id=l.bom_line_id AND b.company_id=l.company_id
      WHERE l.work_order_id=w.id AND (l.required_quantity*w.bom_output_quantity<>w.quantity*l.bom_quantity OR l.bom_quantity<>b.quantity OR l.unit<>b.unit OR l.product_id=w.product_id))
  THEN RAISE EXCEPTION 'Production requirements differ from immutable BOM snapshot' USING ERRCODE='23514'; END IF;
  IF (w.status IN ('draft','approved','cancelled') AND (i.id IS NOT NULL OR c.id IS NOT NULL)) OR
     (w.status='issued' AND (i.id IS NULL OR c.id IS NOT NULL)) OR
     (w.status='completed' AND (i.id IS NULL OR c.id IS NULL))
  THEN RAISE EXCEPTION 'Production state must match actual posted inventory' USING ERRCODE='23514'; END IF;
  IF i.id IS NOT NULL THEN
    SELECT COUNT(*),COALESCE(SUM(material_cost),0) INTO issued_count,material_total FROM production_issue_lines WHERE issue_id=i.id AND company_id=i.company_id;
    IF issued_count<>material_count OR material_total<>i.material_cost OR EXISTS(
      SELECT 1 FROM production_issue_lines x JOIN production_work_order_lines l ON l.id=x.work_order_line_id AND l.company_id=x.company_id
      JOIN inventory_document_lines d ON d.id=x.inventory_document_line_id AND d.company_id=x.company_id
      WHERE x.issue_id=i.id AND (x.quantity<>l.required_quantity OR x.quantity<>d.quantity OR x.unit_cost<>d.unit_cost OR x.batch_number<>d.batch_number))
      OR NOT EXISTS(SELECT 1 FROM inventory_documents d WHERE d.id=i.inventory_document_id AND d.company_id=w.company_id AND d.status='posted' AND d.document_type='production_issue' AND d.warehouse_id=w.source_warehouse_id AND d.business_date=i.business_date)
    THEN RAISE EXCEPTION 'Production issue requires all materials with exact posted cost' USING ERRCODE='23514'; END IF;
  END IF;
  IF c.id IS NOT NULL AND (c.quantity<>w.quantity OR c.material_cost<>i.material_cost OR c.unit_cost<>ROUND(i.material_cost/w.quantity,6) OR c.business_date<i.business_date
      OR NOT EXISTS(SELECT 1 FROM inventory_documents d JOIN inventory_document_lines l ON l.document_id=d.id AND l.company_id=d.company_id
       WHERE d.id=c.inventory_document_id AND d.company_id=w.company_id AND d.status='posted' AND d.document_type='production_receipt' AND d.warehouse_id=w.target_warehouse_id
       AND d.business_date=c.business_date AND l.id=c.inventory_document_line_id AND l.quantity=c.quantity AND l.unit_cost=c.unit_cost AND l.batch_number=c.batch_number))
  THEN RAISE EXCEPTION 'Production completion must capitalize actual issued material cost' USING ERRCODE='23514'; END IF;
 END LOOP;
END; $validate_existing_work$;
--> statement-breakpoint
ALTER TABLE production_boms ADD COLUMN creation_transaction_id bigint NOT NULL DEFAULT txid_current();
ALTER TABLE production_work_orders ADD COLUMN creation_transaction_id bigint NOT NULL DEFAULT txid_current();
--> statement-breakpoint
CREATE TABLE production_bom_revisions (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), bom_id integer NOT NULL,
 revision integer NOT NULL CHECK(revision>0), action text NOT NULL, reason text NOT NULL DEFAULT '',
 actor_user_id integer NOT NULL REFERENCES users(id), request_id text NOT NULL, snapshot_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT production_bom_revisions_parent_fk FOREIGN KEY(bom_id,company_id) REFERENCES production_boms(id,company_id),
 CONSTRAINT production_bom_revisions_action_check CHECK(action IN('baseline','create_bom','revise_bom','copy_bom','archive_bom','replaced')),
 CONSTRAINT production_bom_revisions_snapshot_check CHECK(jsonb_typeof(snapshot_json)='object'
  AND (snapshot_json->>'id') IS NOT DISTINCT FROM bom_id::text AND (snapshot_json->>'revision') IS NOT DISTINCT FROM revision::text
  AND jsonb_typeof(snapshot_json->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(snapshot_json->'lines') BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX production_bom_revisions_identity_uidx ON production_bom_revisions(bom_id,company_id,revision);
CREATE TABLE production_work_order_revisions (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), work_order_id integer NOT NULL,
 revision integer NOT NULL CHECK(revision>0), action text NOT NULL, reason text NOT NULL DEFAULT '',
 actor_user_id integer NOT NULL REFERENCES users(id), request_id text NOT NULL, snapshot_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT production_work_order_revisions_parent_fk FOREIGN KEY(work_order_id,company_id) REFERENCES production_work_orders(id,company_id),
 CONSTRAINT production_work_order_revisions_action_check CHECK(action IN('baseline','create_work_order','update_work_order_draft','copy_work_order','approve','issue','complete','cancel')),
 CONSTRAINT production_work_order_revisions_snapshot_check CHECK(jsonb_typeof(snapshot_json)='object'
  AND (snapshot_json->>'id') IS NOT DISTINCT FROM work_order_id::text AND (snapshot_json->>'revision') IS NOT DISTINCT FROM revision::text
  AND jsonb_typeof(snapshot_json->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(snapshot_json->'lines') BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX production_work_order_revisions_identity_uidx ON production_work_order_revisions(work_order_id,company_id,revision);
--> statement-breakpoint
CREATE TABLE production_bom_origins (
 id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),bom_id integer NOT NULL,
 source_bom_id integer NOT NULL,source_revision integer NOT NULL,action text NOT NULL CHECK(action IN('revise_bom','copy_bom')),
 replaced_bom_id integer,replaced_revision integer,reason text NOT NULL CHECK(char_length(btrim(reason)) BETWEEN 4 AND 500),
 actor_user_id integer NOT NULL REFERENCES users(id),request_id text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT production_bom_origins_parent_fk FOREIGN KEY(bom_id,company_id) REFERENCES production_boms(id,company_id),
 CONSTRAINT production_bom_origins_source_revision_fk FOREIGN KEY(source_bom_id,company_id,source_revision) REFERENCES production_bom_revisions(bom_id,company_id,revision),
 CONSTRAINT production_bom_origins_replaced_revision_fk FOREIGN KEY(replaced_bom_id,company_id,replaced_revision) REFERENCES production_bom_revisions(bom_id,company_id,revision),
 CONSTRAINT production_bom_origins_identity_check CHECK(bom_id<>source_bom_id AND source_revision>0 AND (replaced_bom_id IS NULL)=(replaced_revision IS NULL))
);
CREATE UNIQUE INDEX production_bom_origins_target_uidx ON production_bom_origins(bom_id,company_id);
CREATE TABLE production_work_order_origins (
 id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),work_order_id integer NOT NULL,
 source_work_order_id integer NOT NULL,source_revision integer NOT NULL,reason text NOT NULL CHECK(char_length(btrim(reason)) BETWEEN 4 AND 500),
 actor_user_id integer NOT NULL REFERENCES users(id),request_id text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT production_work_order_origins_parent_fk FOREIGN KEY(work_order_id,company_id) REFERENCES production_work_orders(id,company_id),
 CONSTRAINT production_work_order_origins_source_revision_fk FOREIGN KEY(source_work_order_id,company_id,source_revision) REFERENCES production_work_order_revisions(work_order_id,company_id,revision),
 CONSTRAINT production_work_order_origins_identity_check CHECK(work_order_id<>source_work_order_id AND source_revision>0)
);
CREATE UNIQUE INDEX production_work_order_origins_target_uidx ON production_work_order_origins(work_order_id,company_id);
--> statement-breakpoint
CREATE FUNCTION zhixu_production_origin_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='production_bom_origins' THEN
  IF NOT EXISTS(SELECT 1 FROM production_boms b WHERE b.id=NEW.bom_id AND b.company_id=NEW.company_id AND b.creation_transaction_id=txid_current() AND b.revision=1 AND b.status='active')
   OR (NEW.action='revise_bom' AND NOT EXISTS(SELECT 1 FROM production_boms b JOIN production_boms s ON s.id=NEW.source_bom_id AND s.company_id=b.company_id WHERE b.id=NEW.bom_id AND b.company_id=NEW.company_id AND b.product_id=s.product_id)) THEN
   RAISE EXCEPTION 'BOM provenance must be recorded in its original creation transaction with a valid revision identity' USING ERRCODE='23514';
  END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM production_work_orders w WHERE w.id=NEW.work_order_id AND w.company_id=NEW.company_id AND w.creation_transaction_id=txid_current() AND w.revision=1 AND w.status='draft') THEN
   RAISE EXCEPTION 'Production copy provenance must be recorded in its original draft creation transaction' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER production_bom_origins_insert_guard BEFORE INSERT ON production_bom_origins FOR EACH ROW EXECUTE FUNCTION zhixu_production_origin_insert_guard();
CREATE TRIGGER production_work_order_origins_insert_guard BEFORE INSERT ON production_work_order_origins FOR EACH ROW EXECUTE FUNCTION zhixu_production_origin_insert_guard();
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['production_bom_revisions','production_work_order_revisions','production_bom_origins','production_work_order_origins','production_requests'] LOOP
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation()',t||'_append_only',t);
  EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation()',t||'_no_truncate',t);
 END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION zhixu_production_bom_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM production_boms b WHERE b.id=NEW.bom_id AND b.company_id=NEW.company_id AND b.creation_transaction_id=txid_current()) THEN
  RAISE EXCEPTION 'A published BOM cannot receive additional material lines; create an explicit revision' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER production_bom_lines_insert_guard BEFORE INSERT ON production_bom_lines FOR EACH ROW EXECUTE FUNCTION zhixu_production_bom_insert_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION zhixu_guard_production_work_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Production work orders cannot be deleted' USING ERRCODE='55000'; END IF;
 IF NEW.revision<>OLD.revision+1 OR NOT EXISTS(SELECT 1 FROM production_work_order_revisions WHERE work_order_id=OLD.id AND company_id=OLD.company_id AND revision=OLD.revision) THEN
  RAISE EXCEPTION 'Production changes require the complete previous immutable revision' USING ERRCODE='23514';
 END IF;
 IF OLD.status='draft' AND NEW.status='draft' THEN
  IF OLD.approved_by_user_id IS NOT NULL OR OLD.approved_at IS NOT NULL OR NEW.approved_by_user_id IS NOT NULL OR NEW.approved_at IS NOT NULL
   OR EXISTS(SELECT 1 FROM production_issues WHERE work_order_id=OLD.id AND company_id=OLD.company_id)
   OR EXISTS(SELECT 1 FROM production_completions WHERE work_order_id=OLD.id AND company_id=OLD.company_id)
   OR (to_jsonb(NEW)-ARRAY['bom_id','bom_version','product_id','product_code','product_name','unit','quantity','bom_output_quantity','source_warehouse_id','target_warehouse_id','planned_date','notes','revision','updated_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['bom_id','bom_version','product_id','product_code','product_name','unit','quantity','bom_output_quantity','source_warehouse_id','target_warehouse_id','planned_date','notes','revision','updated_at']) THEN
   RAISE EXCEPTION 'Only a never-approved draft without inventory events may be edited' USING ERRCODE='23514';
  END IF;
 ELSE
  IF NOT (OLD.status='draft' AND NEW.status IN ('approved','cancelled') OR OLD.status='approved' AND NEW.status IN ('issued','cancelled') OR OLD.status='issued' AND NEW.status='completed')
   OR (to_jsonb(NEW)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at'])
   OR (OLD.approved_by_user_id IS NOT NULL AND (NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id OR NEW.approved_at IS DISTINCT FROM OLD.approved_at)) THEN
   RAISE EXCEPTION 'Production snapshot or state transition is invalid' USING ERRCODE='55000';
  END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER production_work_lines_immutable ON production_work_order_lines;
CREATE FUNCTION zhixu_production_work_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w production_work_orders%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' AND (to_jsonb(NEW)-'required_quantity') IS DISTINCT FROM (to_jsonb(OLD)-'required_quantity') THEN
  RAISE EXCEPTION 'Existing work line identity and BOM snapshot cannot be reassigned' USING ERRCODE='23514';
 END IF;
 SELECT * INTO w FROM production_work_orders WHERE id=COALESCE(NEW.work_order_id,OLD.work_order_id) AND company_id=COALESCE(NEW.company_id,OLD.company_id) FOR UPDATE;
 IF w.status<>'draft' OR w.approved_by_user_id IS NOT NULL OR w.approved_at IS NOT NULL
  OR EXISTS(SELECT 1 FROM production_issues WHERE work_order_id=w.id AND company_id=w.company_id)
  OR EXISTS(SELECT 1 FROM production_completions WHERE work_order_id=w.id AND company_id=w.company_id) THEN
  RAISE EXCEPTION 'Only an unapproved production draft may change its materials' USING ERRCODE='23514';
 END IF;
 IF TG_OP<>'INSERT' AND NOT EXISTS(SELECT 1 FROM production_work_order_revisions v WHERE v.work_order_id=w.id AND v.company_id=w.company_id AND v.revision=w.revision
  AND EXISTS(SELECT 1 FROM jsonb_array_elements(v.snapshot_json->'lines') l WHERE l->>'id'=OLD.id::text)) THEN
  RAISE EXCEPTION 'Original work line must remain in the immutable previous revision' USING ERRCODE='23514';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER production_work_lines_draft_guard BEFORE INSERT OR UPDATE OR DELETE ON production_work_order_lines FOR EACH ROW EXECUTE FUNCTION zhixu_production_work_line_guard();
--> statement-breakpoint
CREATE FUNCTION zhixu_production_complete_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w production_work_orders%ROWTYPE; b production_boms%ROWTYPE; s jsonb; tid integer; cid integer;
BEGIN
 IF TG_TABLE_NAME='production_boms' THEN
  SELECT * INTO b FROM production_boms WHERE id=NEW.id AND company_id=NEW.company_id;
  SELECT snapshot_json INTO s FROM production_bom_revisions WHERE bom_id=b.id AND company_id=b.company_id AND revision=b.revision;
  IF s IS NULL OR s->>'status' IS DISTINCT FROM b.status OR (s->>'outputQuantity')::numeric IS DISTINCT FROM b.output_quantity
   OR s->>'productId' IS DISTINCT FROM b.product_id::text OR s->>'productCode' IS DISTINCT FROM b.product_code OR s->>'productName' IS DISTINCT FROM b.product_name
   OR s->>'unit' IS DISTINCT FROM b.unit OR s->>'version' IS DISTINCT FROM b.version::text OR s->>'notes' IS DISTINCT FROM b.notes
   OR jsonb_array_length(s->'lines')<>(SELECT count(*) FROM production_bom_lines WHERE bom_id=b.id AND company_id=b.company_id)
   OR EXISTS(SELECT 1 FROM production_bom_lines l WHERE l.bom_id=b.id AND l.company_id=b.company_id AND NOT EXISTS(
    SELECT 1 FROM jsonb_array_elements(s->'lines') j WHERE j->>'id'=l.id::text AND j->>'productId'=l.product_id::text AND j->>'unit'=l.unit AND j->>'productCode'=l.product_code AND j->>'productName'=l.product_name AND j->>'lineNumber'=l.line_number::text AND (j->>'quantity')::numeric=l.quantity)) THEN
   RAISE EXCEPTION 'BOM mutation requires a complete immutable revision' USING ERRCODE='23514';
  END IF;
 ELSE
  tid:=CASE WHEN TG_TABLE_NAME='production_work_orders' THEN COALESCE(to_jsonb(NEW)->>'id',to_jsonb(OLD)->>'id')::integer ELSE COALESCE(to_jsonb(NEW)->>'work_order_id',to_jsonb(OLD)->>'work_order_id')::integer END;
  cid:=COALESCE(NEW.company_id,OLD.company_id);
  SELECT * INTO w FROM production_work_orders WHERE id=tid AND company_id=cid;
  SELECT snapshot_json INTO s FROM production_work_order_revisions WHERE work_order_id=w.id AND company_id=w.company_id AND revision=w.revision;
  IF s IS NULL OR s->>'status' IS DISTINCT FROM w.status OR (s->>'quantity')::numeric IS DISTINCT FROM w.quantity
   OR s->>'productId' IS DISTINCT FROM w.product_id::text OR s->>'productCode' IS DISTINCT FROM w.product_code OR s->>'productName' IS DISTINCT FROM w.product_name OR s->>'unit' IS DISTINCT FROM w.unit
   OR s->>'bomVersion' IS DISTINCT FROM w.bom_version::text OR (s->>'bomOutputQuantity')::numeric IS DISTINCT FROM w.bom_output_quantity
   OR s->>'bomId' IS DISTINCT FROM w.bom_id::text OR s->>'sourceWarehouseId' IS DISTINCT FROM w.source_warehouse_id::text
   OR s->>'targetWarehouseId' IS DISTINCT FROM w.target_warehouse_id::text OR s->>'plannedDate' IS DISTINCT FROM w.planned_date::text OR s->>'notes' IS DISTINCT FROM w.notes
   OR jsonb_array_length(s->'lines')<>(SELECT count(*) FROM production_work_order_lines WHERE work_order_id=w.id AND company_id=w.company_id)
   OR (SELECT count(*) FROM production_work_order_lines WHERE work_order_id=w.id AND company_id=w.company_id)<>(SELECT count(*) FROM production_bom_lines WHERE bom_id=w.bom_id AND company_id=w.company_id)
   OR EXISTS(SELECT 1 FROM production_work_order_lines l JOIN production_bom_lines bl ON bl.id=l.bom_line_id AND bl.company_id=l.company_id
    WHERE l.work_order_id=w.id AND l.company_id=w.company_id AND (l.required_quantity*w.bom_output_quantity<>w.quantity*bl.quantity OR l.bom_quantity<>bl.quantity OR l.unit<>bl.unit OR NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(s->'lines') j WHERE j->>'id'=l.id::text AND j->>'bomLineId'=l.bom_line_id::text AND j->>'productId'=l.product_id::text AND j->>'unit'=l.unit AND j->>'productCode'=l.product_code AND j->>'productName'=l.product_name AND j->>'lineNumber'=l.line_number::text AND (j->>'bomQuantity')::numeric=l.bom_quantity AND (j->>'requiredQuantity')::numeric=l.required_quantity))) THEN
   RAISE EXCEPTION 'Production mutation must preserve all exact BOM materials and a complete immutable revision' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER production_bom_revision_complete AFTER INSERT OR UPDATE ON production_boms DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_complete_revision();
CREATE CONSTRAINT TRIGGER production_work_revision_complete AFTER INSERT OR UPDATE ON production_work_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_complete_revision();
CREATE CONSTRAINT TRIGGER production_work_line_revision_complete AFTER INSERT OR UPDATE OR DELETE ON production_work_order_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_production_complete_revision();
