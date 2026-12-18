-- Location master data only: no stock quantity, valuation or allocation is introduced.
DO $upgrade$ BEGIN
 BEGIN
  LOCK TABLE operation_request_fences,sales_fulfillment_requests,settlement_requests,custom_field_definitions IN ACCESS EXCLUSIVE MODE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION '请暂停位置/库存/资金录入后重试仓储位置升级；本次没有修改业务数据。' USING ERRCODE='P0061',DETAIL='warehouse_locations_upgrade_busy';
 END;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='operation_request_fences'::regclass AND conname='operation_request_fences_module_check')
 OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='custom_field_definitions'::regclass AND conname='custom_field_definitions_entity_type_check') THEN
  RAISE EXCEPTION 'Required existing location upgrade constraints are missing' USING ERRCODE='23514'; END IF;
 ALTER TABLE operation_request_fences DROP CONSTRAINT operation_request_fences_module_check;
 ALTER TABLE operation_request_fences ADD CONSTRAINT operation_request_fences_module_check CHECK(module IN('sales_fulfillment','settlements','warehouse_locations'));
 ALTER TABLE custom_field_definitions DROP CONSTRAINT custom_field_definitions_entity_type_check;
 ALTER TABLE custom_field_definitions ADD CONSTRAINT custom_field_definitions_entity_type_check CHECK(entity_type IN('customer_group','customer','customer_org_unit','order','order_item','product_category','product_brand','supplier','product','company_department','employee','warehouse','inventory_document','inventory_document_line','warehouse_location'));
END $upgrade$;
--> statement-breakpoint
CREATE TABLE warehouse_locations (
 id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),warehouse_id integer NOT NULL,parent_id integer,
 kind text NOT NULL,code text NOT NULL,name text NOT NULL,status text NOT NULL DEFAULT 'active',notes text NOT NULL DEFAULT '',sort_order integer NOT NULL DEFAULT 0,
 custom_values jsonb NOT NULL DEFAULT '{}',revision integer NOT NULL DEFAULT 1,
 created_by_user_id integer NOT NULL REFERENCES users(id),updated_by_user_id integer NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT warehouse_locations_warehouse_fk FOREIGN KEY(warehouse_id,company_id) REFERENCES warehouses(id,company_id),
 CONSTRAINT warehouse_locations_created_member_fk FOREIGN KEY(company_id,created_by_user_id) REFERENCES company_members(company_id,user_id),
 CONSTRAINT warehouse_locations_updated_member_fk FOREIGN KEY(company_id,updated_by_user_id) REFERENCES company_members(company_id,user_id),
 CONSTRAINT warehouse_locations_kind_check CHECK(kind IN('zone','rack','bin')),
 CONSTRAINT warehouse_locations_status_check CHECK(status IN('active','archived')),
 CONSTRAINT warehouse_locations_values_check CHECK(revision>0 AND sort_order BETWEEN 0 AND 1000000 AND code~'^[A-Z0-9][A-Z0-9._-]{0,59}$'
  AND char_length(btrim(name)) BETWEEN 1 AND 120 AND name=btrim(name) AND name!~'[[:cntrl:]]' AND char_length(notes)<=1000 AND jsonb_typeof(custom_values)='object'),
 CONSTRAINT warehouse_locations_parent_shape_check CHECK((kind='zone' AND parent_id IS NULL) OR(kind='rack' AND parent_id IS NOT NULL) OR kind='bin')
);
CREATE UNIQUE INDEX warehouse_locations_id_company_uidx ON warehouse_locations(id,company_id);
CREATE UNIQUE INDEX warehouse_locations_id_warehouse_company_uidx ON warehouse_locations(id,warehouse_id,company_id);
CREATE UNIQUE INDEX warehouse_locations_code_uidx ON warehouse_locations(company_id,warehouse_id,upper(btrim(code)));
CREATE INDEX warehouse_locations_list_idx ON warehouse_locations(company_id,warehouse_id,sort_order,code,id);
CREATE INDEX warehouse_locations_parent_idx ON warehouse_locations(company_id,warehouse_id,parent_id,status,id);
ALTER TABLE warehouse_locations ADD CONSTRAINT warehouse_locations_parent_fk FOREIGN KEY(parent_id,warehouse_id,company_id) REFERENCES warehouse_locations(id,warehouse_id,company_id);
CREATE TABLE warehouse_location_versions (
 id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),location_id integer NOT NULL,revision integer NOT NULL,
 action text NOT NULL,reason text NOT NULL,actor_user_id integer NOT NULL REFERENCES users(id),request_id text NOT NULL,snapshot_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),creation_transaction_id bigint NOT NULL DEFAULT txid_current(),
 CONSTRAINT warehouse_location_versions_location_fk FOREIGN KEY(location_id,company_id) REFERENCES warehouse_locations(id,company_id),
 CONSTRAINT warehouse_location_versions_member_fk FOREIGN KEY(company_id,actor_user_id) REFERENCES company_members(company_id,user_id),
 CONSTRAINT warehouse_location_versions_values_check CHECK((revision>0 AND action IN('create','update','archive','restore') AND char_length(btrim(reason)) BETWEEN 4 AND 500
  AND request_id~'^[A-Za-z0-9_-]{8,100}$' AND jsonb_typeof(snapshot_json)='object' AND snapshot_json->>'id'=location_id::text
  AND snapshot_json->>'companyId'=company_id::text AND snapshot_json->>'revision'=revision::text) IS TRUE)
);
CREATE UNIQUE INDEX warehouse_location_versions_revision_uidx ON warehouse_location_versions(location_id,company_id,revision);
CREATE UNIQUE INDEX warehouse_location_versions_request_uidx ON warehouse_location_versions(company_id,request_id);
CREATE TABLE warehouse_location_requests (
 id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),actor_user_id integer NOT NULL REFERENCES users(id),request_id text NOT NULL,
 request_hash text NOT NULL,action text NOT NULL,location_id integer NOT NULL,revision integer NOT NULL,response_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),creation_transaction_id bigint NOT NULL DEFAULT txid_current(),
 CONSTRAINT warehouse_location_requests_location_fk FOREIGN KEY(location_id,company_id) REFERENCES warehouse_locations(id,company_id),
 CONSTRAINT warehouse_location_requests_member_fk FOREIGN KEY(company_id,actor_user_id) REFERENCES company_members(company_id,user_id),
 CONSTRAINT warehouse_location_requests_version_fk FOREIGN KEY(location_id,company_id,revision) REFERENCES warehouse_location_versions(location_id,company_id,revision) DEFERRABLE INITIALLY DEFERRED,
 CONSTRAINT warehouse_location_requests_values_check CHECK((revision>0 AND action IN('create','update','archive','restore') AND request_id~'^[A-Za-z0-9_-]{8,100}$'
  AND request_hash~'^[a-f0-9]{64}$' AND jsonb_typeof(response_json)='object' AND response_json->>'companyId'=company_id::text
  AND response_json->>'actorUserId'=actor_user_id::text AND response_json->>'requestId'=request_id AND response_json->>'action'=action
  AND response_json->'replayed'='false'::jsonb AND response_json->'location'->>'id'=location_id::text AND response_json->'location'->>'revision'=revision::text) IS TRUE)
);
CREATE UNIQUE INDEX warehouse_location_requests_scope_uidx ON warehouse_location_requests(company_id,request_id);
ALTER TABLE warehouse_location_versions ADD CONSTRAINT warehouse_location_versions_request_fk FOREIGN KEY(company_id,request_id) REFERENCES warehouse_location_requests(company_id,request_id) DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
-- A canonical snapshot deliberately includes protected custom JSON, not decrypted sensitive values.
CREATE FUNCTION zhixu_warehouse_location_snapshot(cid integer,lid integer) RETURNS jsonb LANGUAGE sql STABLE AS $fn$
 SELECT jsonb_build_object('id',n.id,'companyId',n.company_id,'warehouseId',n.warehouse_id,'warehouseCode',w.code,'warehouseName',w.name,'warehouseStatus',w.status,
  'parentId',n.parent_id,'kind',n.kind,'code',n.code,'name',n.name,'status',n.status,'notes',n.notes,'sortOrder',n.sort_order,'customValues',n.custom_values,'revision',n.revision,
  'createdByUserId',n.created_by_user_id,'updatedByUserId',n.updated_by_user_id,'createdBy',u.display_name,'updatedBy',a.display_name,'createdAt',n.created_at::text,'updatedAt',n.updated_at::text,
  'path',CASE WHEN g.id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id',g.id,'code',g.code,'name',g.name,'kind',g.kind)) END
   ||CASE WHEN p.id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id',p.id,'code',p.code,'name',p.name,'kind',p.kind)) END
   ||jsonb_build_array(jsonb_build_object('id',n.id,'code',n.code,'name',n.name,'kind',n.kind)),
  'effectiveActive',w.status='active' AND n.status='active' AND COALESCE(p.status,'active')='active' AND COALESCE(g.status,'active')='active',
  'directChildCount',(SELECT COUNT(*)::integer FROM warehouse_locations c WHERE c.company_id=n.company_id AND c.warehouse_id=n.warehouse_id AND c.parent_id=n.id),
  'hasChildren',EXISTS(SELECT 1 FROM warehouse_locations c WHERE c.company_id=n.company_id AND c.warehouse_id=n.warehouse_id AND c.parent_id=n.id))
 FROM warehouse_locations n JOIN warehouses w ON w.id=n.warehouse_id AND w.company_id=n.company_id
 JOIN users u ON u.id=n.created_by_user_id JOIN users a ON a.id=n.updated_by_user_id
 LEFT JOIN warehouse_locations p ON p.id=n.parent_id AND p.company_id=n.company_id AND p.warehouse_id=n.warehouse_id
 LEFT JOIN warehouse_locations g ON g.id=p.parent_id AND g.company_id=n.company_id AND g.warehouse_id=n.warehouse_id
 WHERE n.company_id=cid AND n.id=lid
$fn$;
CREATE FUNCTION zhixu_warehouse_location_write_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE parent warehouse_locations%ROWTYPE; wh warehouses%ROWTYPE; needs_active boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),NEW.company_id);
 IF TG_OP='INSERT' THEN
  IF NEW.revision<>1 OR NEW.status<>'active' OR NEW.created_by_user_id<>NEW.updated_by_user_id OR NEW.created_at IS DISTINCT FROM now() OR NEW.updated_at IS DISTINCT FROM now() THEN
   RAISE EXCEPTION 'Location initial version and actors must be genuine' USING ERRCODE='23514'; END IF;
  needs_active:=true;
 ELSE
  IF ROW(NEW.id,NEW.company_id,NEW.warehouse_id,NEW.kind,NEW.created_by_user_id,NEW.created_at) IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.warehouse_id,OLD.kind,OLD.created_by_user_id,OLD.created_at)
   OR NEW.revision<>OLD.revision+1 OR NEW.updated_at IS DISTINCT FROM now() THEN
   RAISE EXCEPTION 'Location identity is immutable and each change requires one new version' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(SELECT 1 FROM warehouse_location_versions WHERE company_id=OLD.company_id AND location_id=OLD.id AND revision=OLD.revision) THEN
   RAISE EXCEPTION 'Previous location version must be retained' USING ERRCODE='23514'; END IF;
  needs_active:=NEW.parent_id IS DISTINCT FROM OLD.parent_id OR(OLD.status='archived' AND NEW.status='active');
  IF NEW.status IS DISTINCT FROM OLD.status AND ROW(NEW.parent_id,NEW.code,NEW.name,NEW.notes,NEW.sort_order,NEW.custom_values)
    IS DISTINCT FROM ROW(OLD.parent_id,OLD.code,OLD.name,OLD.notes,OLD.sort_order,OLD.custom_values) THEN
   RAISE EXCEPTION 'Location status transition cannot also change master fields' USING ERRCODE='23514'; END IF;
 END IF;
 SELECT * INTO wh FROM warehouses WHERE id=NEW.warehouse_id AND company_id=NEW.company_id FOR SHARE;
 IF wh.id IS NULL THEN RAISE EXCEPTION 'Location warehouse mismatch' USING ERRCODE='23503'; END IF;
 IF needs_active AND wh.status<>'active' THEN RAISE EXCEPTION 'Location warehouse is not active' USING ERRCODE='23514'; END IF;
 IF NEW.parent_id IS NOT NULL THEN
  SELECT * INTO parent FROM warehouse_locations WHERE id=NEW.parent_id AND company_id=NEW.company_id AND warehouse_id=NEW.warehouse_id FOR SHARE;
  IF parent.id IS NULL THEN RAISE EXCEPTION 'Location parent must belong to the same warehouse and company' USING ERRCODE='23503'; END IF;
  IF NOT ((NEW.kind='rack' AND parent.kind='zone') OR(NEW.kind='bin' AND parent.kind IN('zone','rack'))) THEN
   RAISE EXCEPTION 'Invalid location parent kind' USING ERRCODE='23514'; END IF;
  IF needs_active AND (parent.status<>'active' OR EXISTS(SELECT 1 FROM warehouse_locations g WHERE g.id=parent.parent_id AND g.company_id=NEW.company_id AND g.status<>'active')) THEN
   RAISE EXCEPTION 'Location ancestors must be active for create, move or restore' USING ERRCODE='23514'; END IF;
 END IF;
 IF NEW.status='archived' AND EXISTS(SELECT 1 FROM warehouse_locations c WHERE c.company_id=NEW.company_id AND c.warehouse_id=NEW.warehouse_id AND c.parent_id=NEW.id AND c.status='active') THEN
  RAISE EXCEPTION 'Location has active children and cannot be archived' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER warehouse_locations_write_guard BEFORE INSERT OR UPDATE ON warehouse_locations FOR EACH ROW EXECUTE FUNCTION zhixu_warehouse_location_write_guard();
CREATE TRIGGER warehouse_locations_no_delete BEFORE DELETE ON warehouse_locations FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER warehouse_locations_no_truncate BEFORE TRUNCATE ON warehouse_locations FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_warehouse_location_version_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE current_row warehouse_locations%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),NEW.company_id);
 SELECT * INTO current_row FROM warehouse_locations WHERE id=NEW.location_id AND company_id=NEW.company_id FOR UPDATE;
 IF current_row.id IS NULL OR current_row.revision<>NEW.revision OR NEW.actor_user_id<>current_row.updated_by_user_id
  OR NEW.creation_transaction_id IS DISTINCT FROM txid_current() OR NEW.created_at IS DISTINCT FROM now()
  OR NEW.snapshot_json IS DISTINCT FROM zhixu_warehouse_location_snapshot(NEW.company_id,NEW.location_id) THEN
  RAISE EXCEPTION 'Location version must exactly retain the actual current master and path' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER warehouse_location_versions_insert_guard BEFORE INSERT ON warehouse_location_versions FOR EACH ROW EXECUTE FUNCTION zhixu_warehouse_location_version_guard();
CREATE TRIGGER warehouse_location_versions_immutable BEFORE UPDATE OR DELETE ON warehouse_location_versions FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER warehouse_location_versions_no_truncate BEFORE TRUNCATE ON warehouse_location_versions FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER warehouse_location_requests_immutable BEFORE UPDATE OR DELETE ON warehouse_location_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER warehouse_location_requests_no_truncate BEFORE TRUNCATE ON warehouse_location_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE FUNCTION zhixu_warehouse_location_final_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE n warehouse_locations%ROWTYPE; v warehouse_location_versions%ROWTYPE; r warehouse_location_requests%ROWTYPE; lid integer; cid integer; rev integer; expected_action text;
BEGIN
 IF TG_TABLE_NAME='warehouse_locations' THEN lid:=NEW.id; cid:=NEW.company_id; rev:=NEW.revision;
 ELSE lid:=NEW.location_id; cid:=NEW.company_id; rev:=NEW.revision; END IF;
 SELECT * INTO n FROM warehouse_locations WHERE id=lid AND company_id=cid;
 SELECT * INTO v FROM warehouse_location_versions WHERE location_id=lid AND company_id=cid AND revision=rev;
 SELECT * INTO r FROM warehouse_location_requests WHERE company_id=cid AND request_id=v.request_id;
 IF n.id IS NULL OR n.revision<>rev OR v.id IS NULL OR r.id IS NULL OR r.location_id<>lid OR r.revision<>rev OR r.action<>v.action OR r.actor_user_id<>v.actor_user_id
  OR v.actor_user_id<>n.updated_by_user_id OR r.creation_transaction_id IS DISTINCT FROM txid_current() OR v.creation_transaction_id IS DISTINCT FROM txid_current()
  OR r.created_at IS DISTINCT FROM now() OR r.response_json IS DISTINCT FROM jsonb_build_object('companyId',cid,'action',v.action,'requestId',v.request_id,'actorUserId',v.actor_user_id,'location',v.snapshot_json,'replayed',false) THEN
  RAISE EXCEPTION 'Location mutation requires its exact complete version and actor-bound receipt' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='warehouse_location_requests' THEN
  IF NEW.id<>r.id THEN RAISE EXCEPTION 'A location version cannot acquire another request receipt' USING ERRCODE='23514'; END IF;
 END IF;
 IF TG_TABLE_NAME='warehouse_locations' THEN
  IF TG_OP='INSERT' THEN expected_action:='create';
  ELSIF OLD.status='active' AND NEW.status='archived' THEN expected_action:='archive';
  ELSIF OLD.status='archived' AND NEW.status='active' THEN expected_action:='restore'; ELSE expected_action:='update'; END IF;
  IF v.action<>expected_action THEN RAISE EXCEPTION 'Location action does not match the actual transition' USING ERRCODE='23514'; END IF;
 END IF;
 IF rev=1 AND v.action<>'create' OR rev>1 AND v.action='create' THEN RAISE EXCEPTION 'Location creation action cannot be reused' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER warehouse_locations_final AFTER INSERT OR UPDATE ON warehouse_locations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_warehouse_location_final_guard();
CREATE CONSTRAINT TRIGGER warehouse_location_versions_final AFTER INSERT ON warehouse_location_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_warehouse_location_final_guard();
CREATE CONSTRAINT TRIGGER warehouse_location_requests_final AFTER INSERT ON warehouse_location_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_warehouse_location_final_guard();
--> statement-breakpoint
-- Preserve existing recovery branches verbatim in meaning; location writes use the inventory lock.
CREATE OR REPLACE FUNCTION zhixu_guard_operation_recovery() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE business_module text; receipt_exists boolean;
BEGIN
 IF TG_TABLE_NAME='operation_request_fences' THEN business_module:=NEW.module;
 ELSIF TG_TABLE_NAME='sales_fulfillment_requests' THEN business_module:='sales_fulfillment';
 ELSIF TG_TABLE_NAME='warehouse_location_requests' THEN business_module:='warehouse_locations';
 ELSIF TG_TABLE_NAME='settlement_requests' THEN business_module:='settlements';
 ELSE RAISE EXCEPTION 'Unsupported operation recovery source' USING ERRCODE='23514'; END IF;
 IF business_module IN('sales_fulfillment','warehouse_locations') THEN PERFORM pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),NEW.company_id);
 ELSE PERFORM pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),NEW.company_id); END IF;
 IF TG_TABLE_NAME='operation_request_fences' THEN
  IF business_module='sales_fulfillment' THEN
   SELECT EXISTS(SELECT 1 FROM sales_fulfillment_requests WHERE company_id=NEW.company_id AND actor_user_id=NEW.actor_user_id AND request_id=NEW.request_id) INTO receipt_exists;
  ELSIF business_module='warehouse_locations' THEN
   SELECT EXISTS(SELECT 1 FROM warehouse_location_requests WHERE company_id=NEW.company_id AND actor_user_id=NEW.actor_user_id AND request_id=NEW.request_id) INTO receipt_exists;
  ELSE
   SELECT EXISTS(SELECT 1 FROM settlement_requests WHERE company_id=NEW.company_id AND actor_user_id=NEW.actor_user_id AND request_id=NEW.request_id) INTO receipt_exists;
  END IF;
  IF receipt_exists THEN RAISE EXCEPTION 'A committed operation cannot be stopped' USING ERRCODE='23514'; END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM operation_request_fences WHERE company_id=NEW.company_id AND module=business_module AND actor_user_id=NEW.actor_user_id AND request_id=NEW.request_id) THEN
   RAISE EXCEPTION 'operation_request_stopped' USING ERRCODE='P0058'; END IF;
 END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER warehouse_location_requests_recovery_guard BEFORE INSERT ON warehouse_location_requests FOR EACH ROW EXECUTE FUNCTION zhixu_guard_operation_recovery();
