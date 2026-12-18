CREATE TABLE inventory_openings (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), opening_number text NOT NULL,
 warehouse_id integer NOT NULL, warehouse_code text NOT NULL, warehouse_name text NOT NULL, batch_managed integer NOT NULL CHECK(batch_managed IN(0,1)),
 cutoff_date date NOT NULL, cost_basis text NOT NULL CHECK(cost_basis='book_cost'), reason text NOT NULL CHECK(char_length(btrim(reason)) BETWEEN 4 AND 500),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN('draft','approved','cancelled','reversed')), revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 source_project_id text, source_project_revision integer, corrects_opening_id integer,
 document_id integer, reversal_document_id integer,
 created_by_user_id integer NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 approved_by_user_id integer REFERENCES users(id), approved_at timestamptz,
 cancel_reason text, reverse_reason text, reversed_by_user_id integer REFERENCES users(id), reversed_at timestamptz,
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,company_id), UNIQUE(company_id,opening_number), UNIQUE(document_id), UNIQUE(reversal_document_id),
 FOREIGN KEY(warehouse_id,company_id) REFERENCES warehouses(id,company_id),
 FOREIGN KEY(source_project_id,company_id) REFERENCES migration_projects(id,company_id),
 FOREIGN KEY(corrects_opening_id,company_id) REFERENCES inventory_openings(id,company_id),
 FOREIGN KEY(document_id,company_id) REFERENCES inventory_documents(id,company_id),
 FOREIGN KEY(reversal_document_id,company_id) REFERENCES inventory_documents(id,company_id),
 CHECK((source_project_id IS NULL AND source_project_revision IS NULL) OR (source_project_id IS NOT NULL AND source_project_revision>0)),
 CHECK(corrects_opening_id IS NULL OR corrects_opening_id<>id),
 CHECK((status IN('draft','cancelled') AND document_id IS NULL AND approved_at IS NULL AND approved_by_user_id IS NULL) OR (status IN('approved','reversed') AND document_id IS NOT NULL AND approved_at IS NOT NULL AND approved_by_user_id IS NOT NULL)),
 CHECK((status='reversed' AND reversal_document_id IS NOT NULL AND reversed_by_user_id IS NOT NULL AND reversed_at IS NOT NULL AND char_length(btrim(reverse_reason))>=4) OR (status<>'reversed' AND reversal_document_id IS NULL AND reversed_by_user_id IS NULL AND reversed_at IS NULL AND reverse_reason IS NULL)),
 CHECK((status='cancelled' AND char_length(btrim(cancel_reason))>=4) OR (status<>'cancelled' AND cancel_reason IS NULL))
);
CREATE UNIQUE INDEX inventory_openings_active_warehouse_uidx ON inventory_openings(company_id,warehouse_id) WHERE status='approved';
CREATE UNIQUE INDEX inventory_openings_active_correction_uidx ON inventory_openings(corrects_opening_id) WHERE corrects_opening_id IS NOT NULL AND status<>'cancelled';
CREATE INDEX inventory_openings_company_date_idx ON inventory_openings(company_id,cutoff_date DESC,id DESC);
CREATE INDEX inventory_openings_warehouse_cutoff_idx ON inventory_openings(company_id,warehouse_id,cutoff_date) WHERE status IN('approved','reversed');
--> statement-breakpoint
CREATE TABLE inventory_opening_lines (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), opening_id integer NOT NULL, line_number integer NOT NULL CHECK(line_number>0),
 product_id integer NOT NULL, product_code text NOT NULL, product_name text NOT NULL, unit text NOT NULL CHECK(char_length(btrim(unit))>0),
 quantity numeric(20,6) NOT NULL CHECK(quantity>=0), unit_cost numeric(20,6) NOT NULL CHECK(unit_cost>=0), source_amount numeric(30,2) NOT NULL CHECK(source_amount>=0),
 batch_number text NOT NULL DEFAULT '', zero_cost_reason text NOT NULL DEFAULT '',
 source_project_id text, source_record_id integer, source_record_revision integer, source_snapshot_hash text,
 document_line_id integer, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,company_id), UNIQUE(opening_id,line_number), UNIQUE(opening_id,product_id,batch_number), UNIQUE(document_line_id),
 FOREIGN KEY(opening_id,company_id) REFERENCES inventory_openings(id,company_id),
 FOREIGN KEY(product_id,company_id) REFERENCES products(id,company_id),
 FOREIGN KEY(source_record_id,source_project_id,company_id) REFERENCES migration_records(id,project_id,company_id),
 FOREIGN KEY(document_line_id,company_id) REFERENCES inventory_document_lines(id,company_id),
 CHECK(source_amount=round(quantity*unit_cost,2)),
 CHECK(quantity=0 OR unit_cost>0 OR char_length(btrim(zero_cost_reason))>=4),
 CHECK((source_record_id IS NULL AND source_project_id IS NULL AND source_record_revision IS NULL AND source_snapshot_hash IS NULL) OR (source_record_id IS NOT NULL AND source_project_id IS NOT NULL AND source_record_revision>0 AND source_snapshot_hash ~ '^[0-9a-f]{64}$'))
);
CREATE INDEX inventory_opening_lines_source_idx ON inventory_opening_lines(company_id,source_record_id);
--> statement-breakpoint
CREATE TABLE inventory_opening_requests (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), request_id text NOT NULL CHECK(char_length(request_id) BETWEEN 8 AND 120),
 request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'), action text NOT NULL CHECK(action IN('create','create_from_migration','approve','cancel','reverse')),
 opening_id integer NOT NULL, actor_user_id integer NOT NULL REFERENCES users(id), response_json jsonb NOT NULL CHECK(jsonb_typeof(response_json)='object'), created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(company_id,request_id), FOREIGN KEY(opening_id,company_id) REFERENCES inventory_openings(id,company_id)
);
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_inventory_opening() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE h inventory_openings; d inventory_documents;
BEGIN
 IF TG_OP='DELETE' OR TG_TABLE_NAME='inventory_opening_requests' THEN RAISE EXCEPTION 'Inventory opening trace is immutable' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='inventory_opening_lines' THEN
  SELECT * INTO h FROM inventory_openings WHERE id=NEW.opening_id AND company_id=NEW.company_id;
  IF TG_OP='INSERT' THEN
   IF h.status<>'draft' OR NEW.source_project_id IS DISTINCT FROM h.source_project_id THEN RAISE EXCEPTION 'Opening lines require matching draft source' USING ERRCODE='23514'; END IF;
  ELSE
   IF (to_jsonb(NEW)-'document_line_id') IS DISTINCT FROM (to_jsonb(OLD)-'document_line_id') OR OLD.document_line_id IS NOT NULL OR NEW.document_line_id IS NULL OR h.status<>'approved' THEN RAISE EXCEPTION 'Opening line snapshot is immutable' USING ERRCODE='23514'; END IF;
   IF NOT EXISTS(SELECT 1 FROM inventory_document_lines l WHERE l.id=NEW.document_line_id AND l.company_id=NEW.company_id AND l.document_id=h.document_id AND l.product_id=NEW.product_id AND l.quantity=NEW.quantity AND l.unit_cost=NEW.unit_cost AND COALESCE(l.batch_number,'')=NEW.batch_number) THEN RAISE EXCEPTION 'Opening line inventory binding mismatch' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
 END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'draft' THEN RAISE EXCEPTION 'Opening must begin as draft' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF (to_jsonb(NEW)-ARRAY['status','revision','document_id','reversal_document_id','approved_by_user_id','approved_at','cancel_reason','reverse_reason','reversed_by_user_id','reversed_at','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','revision','document_id','reversal_document_id','approved_by_user_id','approved_at','cancel_reason','reverse_reason','reversed_by_user_id','reversed_at','updated_at']) OR NEW.revision<>OLD.revision+1 THEN RAISE EXCEPTION 'Opening business snapshot is immutable' USING ERRCODE='23514'; END IF;
 IF NOT ((OLD.status='draft' AND NEW.status IN('approved','cancelled')) OR (OLD.status='approved' AND NEW.status='reversed')) THEN RAISE EXCEPTION 'Invalid opening transition' USING ERRCODE='23514'; END IF;
 IF OLD.status='approved' AND (NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id) THEN RAISE EXCEPTION 'Opening approval is immutable' USING ERRCODE='23514'; END IF;
 IF NEW.status IN('approved','reversed') THEN
  SELECT * INTO d FROM inventory_documents WHERE id=NEW.document_id AND company_id=NEW.company_id;
  IF d.id IS NULL OR d.document_type<>'opening' OR d.status<>'posted' OR d.warehouse_id<>NEW.warehouse_id OR d.business_date<>NEW.cutoff_date OR d.reference_entity_type<>'inventory_opening' OR d.reference_entity_id<>NEW.id::text THEN RAISE EXCEPTION 'Opening document mismatch' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER inventory_openings_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_openings FOR EACH ROW EXECUTE FUNCTION zhixu_guard_inventory_opening();
CREATE TRIGGER inventory_opening_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_opening_lines FOR EACH ROW EXECUTE FUNCTION zhixu_guard_inventory_opening();
CREATE TRIGGER inventory_opening_requests_guard BEFORE UPDATE OR DELETE ON inventory_opening_requests FOR EACH ROW EXECUTE FUNCTION zhixu_guard_inventory_opening();
--> statement-breakpoint
CREATE FUNCTION zhixu_inventory_opening_cutoff() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cutoff date; original_opening integer; allowed boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),NEW.company_id);
 SELECT max(cutoff_date) INTO cutoff FROM inventory_openings WHERE company_id=NEW.company_id AND warehouse_id=NEW.warehouse_id AND status IN('approved','reversed');
 SELECT o.id INTO original_opening FROM inventory_openings o JOIN inventory_movements m ON m.document_id=o.document_id AND m.company_id=o.company_id WHERE m.id=NEW.reversal_of_id AND o.company_id=NEW.company_id;
 SELECT EXISTS(SELECT 1 FROM inventory_openings o JOIN inventory_opening_lines l ON l.opening_id=o.id AND l.company_id=o.company_id
  WHERE o.company_id=NEW.company_id AND o.warehouse_id=NEW.warehouse_id AND l.product_id=NEW.product_id AND l.batch_number=NEW.batch_number AND l.unit_cost=NEW.unit_cost AND (
   (o.status='approved' AND o.document_id=NEW.document_id AND NEW.movement_type='opening' AND l.document_line_id=NEW.document_line_id AND NEW.business_date=o.cutoff_date AND NEW.quantity_delta=l.quantity AND NEW.reversal_of_id IS NULL AND NOT EXISTS(SELECT 1 FROM inventory_movements existing_m WHERE existing_m.company_id=NEW.company_id AND existing_m.document_id=NEW.document_id AND existing_m.document_line_id=NEW.document_line_id))
   OR (o.status='reversed' AND o.reversal_document_id=NEW.document_id AND NEW.movement_type='reversal' AND NEW.business_date>=o.cutoff_date AND NEW.quantity_delta=-l.quantity AND EXISTS(SELECT 1 FROM inventory_movements m WHERE m.id=NEW.reversal_of_id AND m.company_id=o.company_id AND m.document_id=o.document_id AND m.document_line_id=l.document_line_id))
  )) INTO allowed;
 IF allowed THEN RETURN NEW; END IF;
 IF original_opening IS NOT NULL OR EXISTS(SELECT 1 FROM inventory_openings o WHERE o.company_id=NEW.company_id AND (o.document_id=NEW.document_id OR o.reversal_document_id=NEW.document_id)) OR (cutoff IS NOT NULL AND (NEW.business_date<=cutoff OR NEW.movement_type='opening')) THEN RAISE EXCEPTION 'inventory_opening_cutoff' USING ERRCODE='P0048'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER inventory_movements_opening_cutoff BEFORE INSERT OR UPDATE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION zhixu_inventory_opening_cutoff();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_opening_stock_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE doc_id integer; company integer;
BEGIN
 IF TG_TABLE_NAME='inventory_documents' THEN doc_id:=OLD.id; ELSE doc_id:=OLD.document_id; END IF; company:=OLD.company_id;
 IF EXISTS(SELECT 1 FROM inventory_openings WHERE company_id=company AND (document_id=doc_id OR reversal_document_id=doc_id)) THEN RAISE EXCEPTION 'Opening inventory history is immutable' USING ERRCODE='23514'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END; $$;
CREATE TRIGGER opening_document_guard BEFORE UPDATE OR DELETE ON inventory_documents FOR EACH ROW EXECUTE FUNCTION zhixu_guard_opening_stock_history();
CREATE TRIGGER opening_document_line_guard BEFORE UPDATE OR DELETE ON inventory_document_lines FOR EACH ROW EXECUTE FUNCTION zhixu_guard_opening_stock_history();
CREATE TRIGGER opening_movement_guard BEFORE UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION zhixu_guard_opening_stock_history();
--> statement-breakpoint
CREATE FUNCTION zhixu_validate_opening_posting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE h inventory_openings;
BEGIN
 SELECT * INTO h FROM inventory_openings WHERE id=NEW.id AND company_id=NEW.company_id;
 IF h.status NOT IN('approved','reversed') THEN RETURN NULL; END IF;
 IF NOT EXISTS(SELECT 1 FROM inventory_opening_lines WHERE opening_id=h.id) OR EXISTS(
  SELECT 1 FROM inventory_opening_lines l WHERE l.opening_id=h.id AND ((l.quantity=0 AND l.document_line_id IS NOT NULL) OR (l.quantity>0 AND (
   l.document_line_id IS NULL OR (SELECT count(*) FROM inventory_movements m WHERE m.company_id=h.company_id AND m.document_id=h.document_id AND m.document_line_id=l.document_line_id AND m.movement_type='opening' AND m.quantity_delta=l.quantity AND m.unit_cost=l.unit_cost AND m.warehouse_id=h.warehouse_id AND m.product_id=l.product_id AND m.batch_number=l.batch_number)<>1
  )))) THEN RAISE EXCEPTION 'Opening posting is incomplete' USING ERRCODE='23514'; END IF;
 IF h.status='reversed' AND EXISTS(SELECT 1 FROM inventory_movements m WHERE m.company_id=h.company_id AND m.document_id=h.document_id AND NOT EXISTS(SELECT 1 FROM inventory_movements r WHERE r.company_id=h.company_id AND r.document_id=h.reversal_document_id AND r.reversal_of_id=m.id AND r.quantity_delta=-m.quantity_delta AND r.unit_cost=m.unit_cost)) THEN RAISE EXCEPTION 'Opening reversal is incomplete' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER inventory_opening_posting_consistency AFTER INSERT OR UPDATE ON inventory_openings DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_opening_posting();
