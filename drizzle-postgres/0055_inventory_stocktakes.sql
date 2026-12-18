CREATE TABLE inventory_stocktakes (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), number text NOT NULL,
 warehouse_id integer NOT NULL, warehouse_code text NOT NULL, warehouse_name text NOT NULL, batch_managed integer NOT NULL,
 status text NOT NULL DEFAULT 'draft', revision integer NOT NULL DEFAULT 1,
 snapshot_at timestamptz NOT NULL DEFAULT now(), snapshot_date date NOT NULL,
 baseline_json jsonb NOT NULL, baseline_movement_id integer NOT NULL DEFAULT 0,
 reason text NOT NULL, document_custom_values jsonb NOT NULL DEFAULT '{}',
 business_date date, document_id integer, approved_at timestamptz, approved_by_user_id integer REFERENCES users(id),
 created_by_user_id integer NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT inventory_stocktakes_warehouse_fk FOREIGN KEY(warehouse_id,company_id) REFERENCES warehouses(id,company_id),
 CONSTRAINT inventory_stocktakes_document_fk FOREIGN KEY(document_id,company_id) REFERENCES inventory_documents(id,company_id),
 CONSTRAINT inventory_stocktakes_status_check CHECK(status IN ('draft','approved','cancelled')),
 CONSTRAINT inventory_stocktakes_revision_check CHECK(revision>0 AND batch_managed IN(0,1) AND baseline_movement_id>=0),
 CONSTRAINT inventory_stocktakes_baseline_check CHECK(jsonb_typeof(baseline_json)='array' AND jsonb_array_length(baseline_json)<=500),
 CONSTRAINT inventory_stocktakes_reason_check CHECK(char_length(btrim(reason)) BETWEEN 4 AND 500),
 CONSTRAINT inventory_stocktakes_custom_check CHECK(jsonb_typeof(document_custom_values)='object'),
 CONSTRAINT inventory_stocktakes_approval_check CHECK((status='approved' AND business_date IS NOT NULL AND business_date>=snapshot_date AND approved_at IS NOT NULL AND approved_by_user_id IS NOT NULL)
  OR (status<>'approved' AND business_date IS NULL AND document_id IS NULL AND approved_at IS NULL AND approved_by_user_id IS NULL))
);
CREATE UNIQUE INDEX inventory_stocktakes_identity_uidx ON inventory_stocktakes(id,company_id);
CREATE UNIQUE INDEX inventory_stocktakes_number_uidx ON inventory_stocktakes(company_id,number);
CREATE UNIQUE INDEX inventory_stocktakes_document_uidx ON inventory_stocktakes(document_id) WHERE document_id IS NOT NULL;
CREATE INDEX inventory_stocktakes_list_idx ON inventory_stocktakes(company_id,created_at DESC,id DESC);
--> statement-breakpoint
CREATE TABLE inventory_stocktake_lines (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), stocktake_id integer NOT NULL, line_number integer NOT NULL,
 product_id integer NOT NULL, product_code text NOT NULL, product_name text NOT NULL, unit text NOT NULL, batch_number text NOT NULL DEFAULT '',
 baseline_balance_id integer, baseline_revision integer, book_quantity numeric(20,6) NOT NULL, reserved_quantity numeric(20,6) NOT NULL, average_cost numeric(20,6) NOT NULL,
 counted_quantity numeric(20,6), unit_cost numeric(20,6), reason text NOT NULL DEFAULT '', zero_cost_reason text NOT NULL DEFAULT '', custom_values jsonb NOT NULL DEFAULT '{}',
 document_line_id integer,
 CONSTRAINT inventory_stocktake_lines_parent_fk FOREIGN KEY(stocktake_id,company_id) REFERENCES inventory_stocktakes(id,company_id),
 CONSTRAINT inventory_stocktake_lines_product_fk FOREIGN KEY(product_id,company_id) REFERENCES products(id,company_id),
 CONSTRAINT inventory_stocktake_lines_balance_fk FOREIGN KEY(baseline_balance_id,company_id) REFERENCES inventory_balances(id,company_id),
 CONSTRAINT inventory_stocktake_lines_document_line_fk FOREIGN KEY(document_line_id,company_id) REFERENCES inventory_document_lines(id,company_id),
 CONSTRAINT inventory_stocktake_lines_quantities_check CHECK(line_number>0 AND reserved_quantity>=0 AND average_cost>=0 AND (counted_quantity IS NULL OR counted_quantity>=0) AND (unit_cost IS NULL OR unit_cost>=0)),
 CONSTRAINT inventory_stocktake_lines_baseline_check CHECK(((baseline_balance_id IS NOT NULL AND baseline_revision>0) OR (baseline_balance_id IS NULL AND baseline_revision IS NULL AND book_quantity=0 AND reserved_quantity=0 AND average_cost=0)) IS TRUE),
 CONSTRAINT inventory_stocktake_lines_custom_check CHECK(jsonb_typeof(custom_values)='object'),
 CONSTRAINT inventory_stocktake_lines_text_check CHECK(char_length(reason)<=500 AND char_length(zero_cost_reason)<=500 AND char_length(batch_number)<=100)
);
CREATE UNIQUE INDEX inventory_stocktake_lines_identity_uidx ON inventory_stocktake_lines(id,company_id);
CREATE UNIQUE INDEX inventory_stocktake_lines_scope_uidx ON inventory_stocktake_lines(stocktake_id,product_id,batch_number);
CREATE UNIQUE INDEX inventory_stocktake_lines_number_uidx ON inventory_stocktake_lines(stocktake_id,line_number);
CREATE UNIQUE INDEX inventory_stocktake_lines_document_uidx ON inventory_stocktake_lines(document_line_id) WHERE document_line_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE inventory_stocktake_versions (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), stocktake_id integer NOT NULL, revision integer NOT NULL,
 action text NOT NULL, reason text NOT NULL, actor_user_id integer NOT NULL REFERENCES users(id), request_id text NOT NULL, snapshot_json jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT inventory_stocktake_versions_parent_fk FOREIGN KEY(stocktake_id,company_id) REFERENCES inventory_stocktakes(id,company_id),
 CONSTRAINT inventory_stocktake_versions_shape_check CHECK((revision>0 AND action IN('create','save','approve','cancel') AND jsonb_typeof(snapshot_json)='object'
  AND snapshot_json->>'id'=stocktake_id::text AND snapshot_json->>'revision'=revision::text AND jsonb_typeof(snapshot_json->'lines')='array' AND jsonb_array_length(snapshot_json->'lines')<=500) IS TRUE)
);
CREATE UNIQUE INDEX inventory_stocktake_versions_revision_uidx ON inventory_stocktake_versions(stocktake_id,company_id,revision);
CREATE TABLE inventory_stocktake_requests (
 id serial PRIMARY KEY, company_id integer NOT NULL REFERENCES companies(id), request_id text NOT NULL, request_hash text NOT NULL,
 actor_user_id integer NOT NULL REFERENCES users(id), stocktake_id integer NOT NULL, action text NOT NULL, response_json jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT inventory_stocktake_requests_parent_fk FOREIGN KEY(stocktake_id,company_id) REFERENCES inventory_stocktakes(id,company_id),
 CONSTRAINT inventory_stocktake_requests_shape_check CHECK((action IN('create','save','approve','cancel') AND request_hash~'^[a-f0-9]{64}$'
  AND jsonb_typeof(response_json)='object' AND response_json->'stocktake'->>'id'=stocktake_id::text) IS TRUE)
);
CREATE UNIQUE INDEX inventory_stocktake_requests_scope_uidx ON inventory_stocktake_requests(company_id,request_id);
CREATE TRIGGER inventory_stocktake_versions_immutable BEFORE UPDATE OR DELETE ON inventory_stocktake_versions FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_stocktake_versions_no_truncate BEFORE TRUNCATE ON inventory_stocktake_versions FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_stocktake_requests_immutable BEFORE UPDATE OR DELETE ON inventory_stocktake_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_stocktake_requests_no_truncate BEFORE TRUNCATE ON inventory_stocktake_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_stocktakes_no_delete BEFORE DELETE ON inventory_stocktakes FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_stocktakes_no_truncate BEFORE TRUNCATE ON inventory_stocktakes FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER inventory_stocktake_lines_no_truncate BEFORE TRUNCATE ON inventory_stocktake_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_stocktake_header_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actual jsonb; wh warehouses%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),NEW.company_id);
 IF TG_OP='INSERT' THEN
  SELECT * INTO wh FROM warehouses WHERE id=NEW.warehouse_id AND company_id=NEW.company_id FOR SHARE;
  IF wh.id IS NULL OR wh.status<>'active' OR ROW(NEW.warehouse_code,NEW.warehouse_name,NEW.batch_managed) IS DISTINCT FROM ROW(wh.code,wh.name,wh.batch_managed)
   OR NEW.status<>'draft' OR NEW.revision<>1 OR NEW.snapshot_date<>(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date THEN RAISE EXCEPTION 'stocktake invalid initial snapshot' USING ERRCODE='23514'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('balanceId',b.id,'productId',b.product_id,'productCode',p.code,'productName',p.name,'unit',p.unit,'batchNumber',b.batch_number,
   'revision',b.revision,'quantity',b.quantity_on_hand::text,'reserved',b.quantity_reserved::text,'cost',b.average_cost::text) ORDER BY b.id),'[]') INTO actual
   FROM inventory_balances b JOIN products p ON p.id=b.product_id AND p.company_id=b.company_id WHERE b.company_id=NEW.company_id AND b.warehouse_id=NEW.warehouse_id;
  IF NEW.baseline_json IS DISTINCT FROM actual OR NEW.baseline_movement_id<>(SELECT COALESCE(MAX(id),0) FROM inventory_movements WHERE company_id=NEW.company_id AND warehouse_id=NEW.warehouse_id)
   THEN RAISE EXCEPTION 'stocktake snapshot must cover the entire current warehouse' USING ERRCODE='23514'; END IF;
 ELSE
  IF OLD.status<>'draft' OR NEW.revision<>OLD.revision+1 OR ROW(NEW.id,NEW.company_id,NEW.number,NEW.warehouse_id,NEW.warehouse_code,NEW.warehouse_name,NEW.batch_managed,NEW.snapshot_at,NEW.snapshot_date,NEW.baseline_json,NEW.baseline_movement_id,NEW.created_by_user_id,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.number,OLD.warehouse_id,OLD.warehouse_code,OLD.warehouse_name,OLD.batch_managed,OLD.snapshot_at,OLD.snapshot_date,OLD.baseline_json,OLD.baseline_movement_id,OLD.created_by_user_id,OLD.created_at)
   THEN RAISE EXCEPTION 'stocktake identity and baseline are immutable; only a draft may advance one revision' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(SELECT 1 FROM inventory_stocktake_versions WHERE stocktake_id=OLD.id AND company_id=OLD.company_id AND revision=OLD.revision) THEN
   RAISE EXCEPTION 'stocktake previous revision must be retained before editing' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER inventory_stocktakes_guard BEFORE INSERT OR UPDATE ON inventory_stocktakes FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_header_guard();
--> statement-breakpoint
CREATE FUNCTION zhixu_stocktake_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent inventory_stocktakes%ROWTYPE; entry jsonb; l inventory_stocktake_lines%ROWTYPE;
BEGIN
 IF TG_OP='DELETE' THEN l:=OLD; ELSE l:=NEW; END IF;
 SELECT * INTO parent FROM inventory_stocktakes WHERE id=l.stocktake_id AND company_id=l.company_id FOR UPDATE;
 IF parent.id IS NULL OR parent.status<>'draft' THEN RAISE EXCEPTION 'only draft stocktake lines may change' USING ERRCODE='23514'; END IF;
 IF TG_OP='DELETE' THEN
  IF OLD.baseline_balance_id IS NOT NULL THEN RAISE EXCEPTION 'baseline stocktake lines cannot be removed' USING ERRCODE='23514'; END IF; RETURN OLD;
 END IF;
 IF TG_OP='UPDATE' AND ROW(NEW.id,NEW.company_id,NEW.stocktake_id,NEW.product_id,NEW.product_code,NEW.product_name,NEW.unit,NEW.batch_number,NEW.baseline_balance_id,NEW.baseline_revision,NEW.book_quantity,NEW.reserved_quantity,NEW.average_cost)
  IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.stocktake_id,OLD.product_id,OLD.product_code,OLD.product_name,OLD.unit,OLD.batch_number,OLD.baseline_balance_id,OLD.baseline_revision,OLD.book_quantity,OLD.reserved_quantity,OLD.average_cost)
  THEN RAISE EXCEPTION 'stocktake line identity and baseline cannot change' USING ERRCODE='23514'; END IF;
 IF l.baseline_balance_id IS NOT NULL THEN
  SELECT j INTO entry FROM jsonb_array_elements(parent.baseline_json) j WHERE (j->>'balanceId')::integer=l.baseline_balance_id;
  IF entry IS NULL OR (entry->>'productId')::integer<>l.product_id OR entry->>'batchNumber'<>l.batch_number OR entry->>'unit'<>l.unit
   OR entry->>'productCode'<>l.product_code OR entry->>'productName'<>l.product_name OR (entry->>'revision')::integer<>l.baseline_revision
   OR (entry->>'quantity')::numeric<>l.book_quantity OR (entry->>'reserved')::numeric<>l.reserved_quantity OR (entry->>'cost')::numeric<>l.average_cost
   THEN RAISE EXCEPTION 'stocktake line does not match its immutable baseline' USING ERRCODE='23514'; END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(parent.baseline_json) j WHERE (j->>'productId')::integer=l.product_id AND j->>'batchNumber'=l.batch_number)
    OR NOT EXISTS(SELECT 1 FROM products p WHERE p.id=l.product_id AND p.company_id=l.company_id AND p.unit=l.unit)
   THEN RAISE EXCEPTION 'discovered stocktake line conflicts with baseline or product unit' USING ERRCODE='23514'; END IF;
 END IF;
 IF (parent.batch_managed=1 AND btrim(l.batch_number)='') OR (parent.batch_managed=0 AND l.batch_number<>'') THEN RAISE EXCEPTION 'stocktake batch does not match warehouse' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER inventory_stocktake_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_stocktake_lines FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_line_guard();
--> statement-breakpoint
CREATE FUNCTION zhixu_stocktake_snapshot_lines(stocktake integer, tenant integer) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT COALESCE(jsonb_agg(jsonb_build_object(
  'id',l.id,'lineNumber',l.line_number,'productId',l.product_id,'productCode',l.product_code,'productName',l.product_name,'unit',l.unit,'productStatus',p.status,
  'batchNumber',l.batch_number,'baselineBalanceId',l.baseline_balance_id,'baselineRevision',l.baseline_revision,
  'bookQuantity',l.book_quantity::text,'reservedQuantity',l.reserved_quantity::text,'averageCost',l.average_cost::text,
  'countedQuantity',l.counted_quantity::text,'differenceQuantity',(l.counted_quantity-l.book_quantity)::text,
  'differenceCost',((l.counted_quantity-l.book_quantity)*CASE WHEN l.counted_quantity>l.book_quantity AND l.book_quantity<=0 THEN l.unit_cost ELSE l.average_cost END)::text,
  'unitCost',l.unit_cost::text,'zeroCostReason',l.zero_cost_reason,'reason',l.reason,'customValues',l.custom_values,'documentLineId',l.document_line_id
 ) ORDER BY l.line_number,l.id),'[]') FROM inventory_stocktake_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.stocktake_id=stocktake AND l.company_id=tenant
$$;
CREATE FUNCTION zhixu_stocktake_snapshot_history(stocktake integer, tenant integer) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT COALESCE(jsonb_agg(jsonb_build_object('revision',v.revision,'action',v.action,'reason',v.reason,'actor',u.display_name,'createdAt',v.created_at::text) ORDER BY v.revision DESC),'[]')
 FROM inventory_stocktake_versions v JOIN users u ON u.id=v.actor_user_id WHERE v.stocktake_id=stocktake AND v.company_id=tenant
$$;
CREATE FUNCTION zhixu_stocktake_version_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s inventory_stocktakes%ROWTYPE;
BEGIN
 SELECT * INTO s FROM inventory_stocktakes WHERE id=NEW.stocktake_id AND company_id=NEW.company_id FOR UPDATE;
 IF s.id IS NULL OR s.revision<>NEW.revision OR s.reason IS DISTINCT FROM NEW.reason
  OR (NEW.revision=1 AND NEW.action<>'create') OR (NEW.revision>1 AND NEW.action='create')
  OR NEW.action IS DISTINCT FROM (CASE WHEN s.status='approved' THEN 'approve' WHEN s.status='cancelled' THEN 'cancel' WHEN s.revision=1 THEN 'create' ELSE 'save' END)
  OR NEW.snapshot_json->'lines' IS DISTINCT FROM zhixu_stocktake_snapshot_lines(s.id,s.company_id)
  OR NEW.snapshot_json->'history' IS DISTINCT FROM zhixu_stocktake_snapshot_history(s.id,s.company_id)
  THEN RAISE EXCEPTION 'stocktake version must capture the current complete revision' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER inventory_stocktake_versions_insert_guard BEFORE INSERT ON inventory_stocktake_versions FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_version_insert_guard();
CREATE FUNCTION zhixu_stocktake_request_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM inventory_stocktake_versions v JOIN inventory_stocktakes s ON s.id=v.stocktake_id AND s.company_id=v.company_id AND s.revision=v.revision
  WHERE v.company_id=NEW.company_id AND v.stocktake_id=NEW.stocktake_id AND v.request_id=NEW.request_id AND v.action=NEW.action AND v.actor_user_id=NEW.actor_user_id
   AND ((NEW.response_json->'stocktake')-'history')=(v.snapshot_json-'history')
   AND NEW.response_json->'stocktake'->'history'=zhixu_stocktake_snapshot_history(s.id,s.company_id))
  THEN RAISE EXCEPTION 'stocktake request receipt must match the committed actor and full version' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER inventory_stocktake_requests_insert_guard BEFORE INSERT ON inventory_stocktake_requests FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_request_insert_guard();
--> statement-breakpoint
CREATE FUNCTION zhixu_stocktake_final_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s inventory_stocktakes%ROWTYPE; n integer; differences integer; v jsonb;
BEGIN
 SELECT * INTO s FROM inventory_stocktakes WHERE id=NEW.id AND company_id=NEW.company_id;
 SELECT count(*),count(*) FILTER(WHERE counted_quantity IS NOT NULL AND counted_quantity<>book_quantity) INTO n,differences FROM inventory_stocktake_lines WHERE stocktake_id=s.id AND company_id=s.company_id;
 IF n>500 OR EXISTS(SELECT 1 FROM jsonb_array_elements(s.baseline_json) j WHERE NOT EXISTS(SELECT 1 FROM inventory_stocktake_lines l WHERE l.stocktake_id=s.id AND l.company_id=s.company_id AND l.baseline_balance_id=(j->>'balanceId')::integer))
  THEN RAISE EXCEPTION 'stocktake must retain every baseline line' USING ERRCODE='23514'; END IF;
 SELECT snapshot_json INTO v FROM inventory_stocktake_versions WHERE stocktake_id=s.id AND company_id=s.company_id AND revision=s.revision;
 IF v IS NULL OR NOT(v ?& ARRAY['id','number','warehouseId','warehouseCode','warehouseName','warehouseStatus','batchManaged','status','revision','snapshotAt','snapshotDate','createdAt','createdBy','approvedAt','approvedBy','businessDate','documentId','documentNumber','reason','lineCount','countedLineCount','differenceCount','stockCostDifference','documentCustomValues','lines','history'])
  OR jsonb_array_length(v->'lines')<>n OR v->>'status' IS DISTINCT FROM s.status OR v->>'reason' IS DISTINCT FROM s.reason
  OR v->>'number' IS DISTINCT FROM s.number OR (v->>'warehouseId')::integer IS DISTINCT FROM s.warehouse_id OR v->>'warehouseCode' IS DISTINCT FROM s.warehouse_code OR v->>'warehouseName' IS DISTINCT FROM s.warehouse_name
  OR (v->>'batchManaged')::boolean IS DISTINCT FROM (s.batch_managed=1) OR (v->>'snapshotAt')::timestamptz IS DISTINCT FROM s.snapshot_at OR (v->>'createdAt')::timestamptz IS DISTINCT FROM s.created_at
  OR (v->>'approvedAt')::timestamptz IS DISTINCT FROM s.approved_at OR v->>'createdBy' IS DISTINCT FROM (SELECT display_name FROM users WHERE id=s.created_by_user_id)
  OR v->>'approvedBy' IS DISTINCT FROM (SELECT display_name FROM users WHERE id=s.approved_by_user_id)
  OR v->>'warehouseStatus' IS DISTINCT FROM (SELECT status FROM warehouses WHERE id=s.warehouse_id AND company_id=s.company_id)
  OR v->>'documentNumber' IS DISTINCT FROM (SELECT document_number FROM inventory_documents WHERE id=s.document_id AND company_id=s.company_id)
  OR (v->>'lineCount')::integer IS DISTINCT FROM n OR (v->>'differenceCount')::integer IS DISTINCT FROM differences
  OR (v->>'countedLineCount')::integer IS DISTINCT FROM (SELECT count(*)::integer FROM inventory_stocktake_lines WHERE stocktake_id=s.id AND counted_quantity IS NOT NULL)
  OR (v->>'stockCostDifference')::numeric IS DISTINCT FROM (SELECT CASE WHEN count(*) FILTER(WHERE counted_quantity IS NULL OR (counted_quantity>book_quantity AND book_quantity<=0 AND unit_cost IS NULL))>0 THEN NULL ELSE COALESCE(sum((counted_quantity-book_quantity)*CASE WHEN counted_quantity>book_quantity AND book_quantity<=0 THEN unit_cost ELSE average_cost END),0) END FROM inventory_stocktake_lines WHERE stocktake_id=s.id)
  OR v->>'snapshotDate' IS DISTINCT FROM s.snapshot_date::text OR (v->>'documentId')::integer IS DISTINCT FROM s.document_id OR (v->>'businessDate')::date IS DISTINCT FROM s.business_date
  OR v->'documentCustomValues' IS DISTINCT FROM s.document_custom_values
  OR v->'lines' IS DISTINCT FROM zhixu_stocktake_snapshot_lines(s.id,s.company_id)
  OR (SELECT count(DISTINCT j->>'id') FROM jsonb_array_elements(v->'lines') j)<>n
  THEN RAISE EXCEPTION 'stocktake requires a complete immutable revision' USING ERRCODE='23514'; END IF;
 IF s.status='approved' THEN
  IF s.business_date>(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date OR s.business_date<s.snapshot_date THEN RAISE EXCEPTION 'stocktake business date must describe the actual current count' USING ERRCODE='23514'; END IF;
  IF EXISTS(SELECT 1 FROM inventory_openings WHERE company_id=s.company_id AND warehouse_id=s.warehouse_id AND status IN('approved','reversed') AND cutoff_date>=s.business_date)
   THEN RAISE EXCEPTION 'inventory_opening_cutoff' USING ERRCODE='P0048'; END IF;
  IF n=0 OR EXISTS(SELECT 1 FROM inventory_stocktake_lines l WHERE l.stocktake_id=s.id AND (l.counted_quantity IS NULL OR l.counted_quantity<l.reserved_quantity
    OR (l.counted_quantity<>l.book_quantity AND char_length(btrim(l.reason))<4)
    OR (l.counted_quantity>l.book_quantity AND l.book_quantity<=0 AND l.unit_cost IS NULL)
    OR (l.counted_quantity>l.book_quantity AND (CASE WHEN l.book_quantity<=0 THEN l.unit_cost ELSE l.average_cost END)=0 AND char_length(btrim(l.zero_cost_reason))<4)))
   THEN RAISE EXCEPTION 'stocktake approval requires complete actual quantities and cost evidence' USING ERRCODE='23514'; END IF;
  IF (differences=0 AND s.document_id IS NOT NULL) OR (differences>0 AND s.document_id IS NULL) THEN RAISE EXCEPTION 'stocktake document must exist exactly when differences exist' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(SELECT 1 FROM warehouses w WHERE w.id=s.warehouse_id AND w.company_id=s.company_id AND w.status='active' AND w.batch_managed=s.batch_managed)
   OR EXISTS(SELECT 1 FROM inventory_stocktake_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.stocktake_id=s.id AND (p.unit<>l.unit OR p.status<>'active'))
   OR (SELECT COALESCE(MAX(id),0) FROM inventory_movements WHERE company_id=s.company_id AND warehouse_id=s.warehouse_id AND (s.document_id IS NULL OR document_id<>s.document_id))<>s.baseline_movement_id
   OR EXISTS(SELECT 1 FROM inventory_balances b WHERE b.company_id=s.company_id AND b.warehouse_id=s.warehouse_id AND NOT EXISTS(SELECT 1 FROM inventory_stocktake_lines l WHERE l.stocktake_id=s.id AND l.product_id=b.product_id AND l.batch_number=b.batch_number AND (l.baseline_balance_id=b.id OR (l.baseline_balance_id IS NULL AND l.counted_quantity>0))))
   OR EXISTS(SELECT 1 FROM inventory_stocktake_lines l WHERE l.stocktake_id=s.id AND (l.baseline_balance_id IS NOT NULL OR l.counted_quantity>0) AND NOT EXISTS(
    SELECT 1 FROM inventory_balances b WHERE b.company_id=s.company_id AND b.warehouse_id=s.warehouse_id AND b.product_id=l.product_id AND b.batch_number=l.batch_number
     AND b.quantity_on_hand=l.counted_quantity AND b.quantity_reserved=l.reserved_quantity
     AND b.revision=CASE WHEN l.baseline_balance_id IS NULL THEN 1 ELSE l.baseline_revision+CASE WHEN l.counted_quantity<>l.book_quantity THEN 1 ELSE 0 END END
     AND b.average_cost=CASE WHEN l.counted_quantity>l.book_quantity AND l.book_quantity<=0 THEN l.unit_cost ELSE l.average_cost END))
   THEN RAISE EXCEPTION 'stocktake baseline changed or final balances do not match the approved count' USING ERRCODE='23514'; END IF;
  IF differences>0 AND (NOT EXISTS(SELECT 1 FROM inventory_documents d WHERE d.id=s.document_id AND d.company_id=s.company_id AND d.warehouse_id=s.warehouse_id AND d.document_type='adjustment' AND d.status='posted'
    AND d.reference_entity_type='inventory_stocktake' AND d.reference_entity_id=s.id::text AND d.business_date=s.business_date AND d.approved_by_user_id=s.approved_by_user_id)
    OR (SELECT count(*) FROM inventory_document_lines WHERE document_id=s.document_id AND company_id=s.company_id)<>differences
    OR (SELECT count(*) FROM inventory_movements WHERE document_id=s.document_id AND company_id=s.company_id)<>differences
    OR EXISTS(SELECT 1 FROM inventory_stocktake_lines l WHERE l.stocktake_id=s.id AND l.counted_quantity=l.book_quantity AND l.document_line_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM inventory_stocktake_lines l WHERE l.stocktake_id=s.id AND l.counted_quantity<>l.book_quantity AND NOT EXISTS(
      SELECT 1 FROM inventory_document_lines dl JOIN inventory_movements m ON m.document_line_id=dl.id AND m.company_id=dl.company_id
      WHERE dl.id=l.document_line_id AND dl.document_id=s.document_id AND dl.company_id=s.company_id AND dl.product_id=l.product_id AND dl.batch_number=l.batch_number
       AND dl.quantity=ABS(l.counted_quantity-l.book_quantity) AND dl.unit_cost=CASE WHEN l.counted_quantity>l.book_quantity AND l.book_quantity<=0 THEN l.unit_cost ELSE l.average_cost END
       AND m.document_id=s.document_id AND m.warehouse_id=s.warehouse_id AND m.product_id=l.product_id AND m.batch_number=l.batch_number AND m.business_date=s.business_date
       AND m.movement_type='adjustment' AND m.created_by_user_id=s.approved_by_user_id AND m.reversal_of_id IS NULL
       AND m.quantity_delta=l.counted_quantity-l.book_quantity AND m.unit_cost=CASE WHEN l.counted_quantity>l.book_quantity AND l.book_quantity<=0 THEN l.unit_cost ELSE l.average_cost END)))
    THEN RAISE EXCEPTION 'stocktake differences must match actual posted movements and source document' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER inventory_stocktakes_complete AFTER INSERT OR UPDATE ON inventory_stocktakes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_final_guard();
--> statement-breakpoint
CREATE FUNCTION zhixu_stocktake_line_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_id integer; tenant integer; l inventory_stocktake_lines%ROWTYPE; v jsonb; item jsonb;
BEGIN
 IF TG_OP='DELETE' THEN parent_id:=OLD.stocktake_id; tenant:=OLD.company_id; ELSE parent_id:=NEW.stocktake_id; tenant:=NEW.company_id; END IF;
 SELECT x.snapshot_json INTO v FROM inventory_stocktake_versions x JOIN inventory_stocktakes s ON s.id=x.stocktake_id AND s.company_id=x.company_id AND s.revision=x.revision WHERE s.id=parent_id AND s.company_id=tenant;
 IF TG_OP='DELETE' THEN
  IF v IS NULL OR EXISTS(SELECT 1 FROM jsonb_array_elements(v->'lines') j WHERE (j->>'id')::integer=OLD.id) THEN RAISE EXCEPTION 'deleted discovered line must be recorded in a new full revision' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
 SELECT * INTO l FROM inventory_stocktake_lines WHERE id=NEW.id AND company_id=tenant;
 IF l.id IS NULL THEN RETURN NULL; END IF;
 SELECT j INTO item FROM jsonb_array_elements(v->'lines') j WHERE (j->>'id')::integer=l.id;
 IF item IS NULL OR (item->>'lineNumber')::integer IS DISTINCT FROM l.line_number OR (item->>'countedQuantity')::numeric IS DISTINCT FROM l.counted_quantity OR (item->>'unitCost')::numeric IS DISTINCT FROM l.unit_cost
  OR item->>'reason' IS DISTINCT FROM l.reason OR item->>'zeroCostReason' IS DISTINCT FROM l.zero_cost_reason OR (item->>'productId')::integer IS DISTINCT FROM l.product_id
  OR item->>'batchNumber' IS DISTINCT FROM l.batch_number OR item->>'unit' IS DISTINCT FROM l.unit OR (item->>'documentLineId')::integer IS DISTINCT FROM l.document_line_id
  OR item->>'productCode' IS DISTINCT FROM l.product_code OR item->>'productName' IS DISTINCT FROM l.product_name
  OR (item->>'baselineBalanceId')::integer IS DISTINCT FROM l.baseline_balance_id OR (item->>'baselineRevision')::integer IS DISTINCT FROM l.baseline_revision
  OR (item->>'bookQuantity')::numeric IS DISTINCT FROM l.book_quantity OR (item->>'reservedQuantity')::numeric IS DISTINCT FROM l.reserved_quantity OR (item->>'averageCost')::numeric IS DISTINCT FROM l.average_cost
  OR item->'customValues' IS DISTINCT FROM l.custom_values
  THEN RAISE EXCEPTION 'stocktake line change requires matching immutable full revision' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER inventory_stocktake_lines_version AFTER INSERT OR UPDATE OR DELETE ON inventory_stocktake_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_line_version_guard();
--> statement-breakpoint
CREATE FUNCTION zhixu_stocktake_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s inventory_stocktakes%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' AND OLD.reference_entity_type='inventory_stocktake' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'stocktake source document is immutable' USING ERRCODE='23514'; END IF;
 IF NEW.reference_entity_type IS DISTINCT FROM 'inventory_stocktake' THEN RETURN NEW; END IF;
 IF NEW.reference_entity_id!~'^[1-9][0-9]{0,9}$' THEN RAISE EXCEPTION 'invalid stocktake source identity' USING ERRCODE='23514'; END IF;
 SELECT * INTO s FROM inventory_stocktakes WHERE id=NEW.reference_entity_id::integer AND company_id=NEW.company_id FOR UPDATE;
 IF s.id IS NULL OR s.status<>'draft' OR s.warehouse_id<>NEW.warehouse_id OR NEW.document_type<>'adjustment' OR NEW.business_date<s.snapshot_date
   OR EXISTS(SELECT 1 FROM inventory_documents WHERE company_id=s.company_id AND reference_entity_type='inventory_stocktake' AND reference_entity_id=s.id::text)
  THEN RAISE EXCEPTION 'invalid stocktake source document' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER inventory_stocktake_document_guard BEFORE INSERT OR UPDATE ON inventory_documents FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_document_guard();
CREATE FUNCTION zhixu_stocktake_document_final_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.reference_entity_type='inventory_stocktake' AND NOT EXISTS(SELECT 1 FROM inventory_stocktakes WHERE company_id=NEW.company_id AND id::text=NEW.reference_entity_id AND status='approved' AND document_id=NEW.id)
  THEN RAISE EXCEPTION 'stocktake source and posted document must be linked in one transaction' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER inventory_stocktake_document_complete AFTER INSERT ON inventory_documents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_document_final_guard();
CREATE FUNCTION zhixu_stocktake_posted_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP IN('UPDATE','DELETE') AND EXISTS(SELECT 1 FROM inventory_documents WHERE id=OLD.document_id AND company_id=OLD.company_id AND reference_entity_type='inventory_stocktake')
  THEN RAISE EXCEPTION 'stocktake posted source lines and movements are immutable' USING ERRCODE='23514'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 IF EXISTS(SELECT 1 FROM inventory_documents d JOIN inventory_stocktakes s ON s.company_id=d.company_id AND s.id::text=d.reference_entity_id
  WHERE d.id=NEW.document_id AND d.company_id=NEW.company_id AND d.reference_entity_type='inventory_stocktake' AND (s.status<>'draft' OR TG_OP='UPDATE'))
  THEN RAISE EXCEPTION 'cannot append lines or movements to an approved stocktake' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER inventory_stocktake_document_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_document_lines FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_posted_line_guard();
CREATE TRIGGER inventory_stocktake_movements_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_posted_line_guard();
CREATE FUNCTION zhixu_stocktake_posted_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM inventory_stocktakes WHERE document_id IS NOT NULL) THEN RAISE EXCEPTION 'stocktake source documents and movements cannot be truncated' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER inventory_stocktake_documents_no_truncate BEFORE TRUNCATE ON inventory_documents FOR EACH STATEMENT EXECUTE FUNCTION zhixu_stocktake_posted_no_truncate();
CREATE TRIGGER inventory_stocktake_doclines_no_truncate BEFORE TRUNCATE ON inventory_document_lines FOR EACH STATEMENT EXECUTE FUNCTION zhixu_stocktake_posted_no_truncate();
CREATE TRIGGER inventory_stocktake_movements_no_truncate BEFORE TRUNCATE ON inventory_movements FOR EACH STATEMENT EXECUTE FUNCTION zhixu_stocktake_posted_no_truncate();
--> statement-breakpoint
CREATE FUNCTION zhixu_stocktake_product_unit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.unit IS DISTINCT FROM OLD.unit AND EXISTS(SELECT 1 FROM inventory_stocktake_lines WHERE company_id=OLD.company_id AND product_id=OLD.id) THEN
  RAISE EXCEPTION 'stocktake_product_unit_locked' USING ERRCODE='P0055';
 END IF; RETURN NEW;
END $$;
CREATE TRIGGER inventory_stocktake_product_unit_guard BEFORE UPDATE OF unit ON products FOR EACH ROW EXECUTE FUNCTION zhixu_stocktake_product_unit_guard();
