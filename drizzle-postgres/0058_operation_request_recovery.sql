-- Candidate only. Successful business receipts are preserved verbatim.
DO $$ BEGIN
 BEGIN
  LOCK TABLE sales_fulfillment_requests,settlement_requests IN ACCESS EXCLUSIVE MODE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'Pause sales/settlement posting and retry request recovery upgrade' USING ERRCODE='P0058';
 END;
END $$;
--> statement-breakpoint
CREATE TABLE operation_request_fences (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 module text NOT NULL,
 actor_user_id integer NOT NULL REFERENCES users(id),
 request_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT operation_request_fences_identity_check CHECK(request_id~'^[A-Za-z0-9_-]{8,100}$'),
 CONSTRAINT operation_request_fences_module_check CHECK(module IN('sales_fulfillment','settlements'))
);
CREATE UNIQUE INDEX operation_request_fences_scope_uidx ON operation_request_fences(company_id,module,actor_user_id,request_id);
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_operation_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE business_module text; receipt_exists boolean;
BEGIN
 IF TG_TABLE_NAME='operation_request_fences' THEN business_module:=NEW.module;
 ELSIF TG_TABLE_NAME='sales_fulfillment_requests' THEN business_module:='sales_fulfillment';
 ELSE business_module:='settlements'; END IF;
 IF business_module='sales_fulfillment' THEN
  PERFORM pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),NEW.company_id);
 ELSE
  PERFORM pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),NEW.company_id);
 END IF;
 IF TG_TABLE_NAME='operation_request_fences' THEN
  IF business_module='sales_fulfillment' THEN
   SELECT EXISTS(SELECT 1 FROM sales_fulfillment_requests WHERE company_id=NEW.company_id AND actor_user_id=NEW.actor_user_id AND request_id=NEW.request_id) INTO receipt_exists;
  ELSE
   SELECT EXISTS(SELECT 1 FROM settlement_requests WHERE company_id=NEW.company_id AND actor_user_id=NEW.actor_user_id AND request_id=NEW.request_id) INTO receipt_exists;
  END IF;
  IF receipt_exists THEN RAISE EXCEPTION 'A committed operation cannot be stopped' USING ERRCODE='23514'; END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM operation_request_fences WHERE company_id=NEW.company_id AND module=business_module AND actor_user_id=NEW.actor_user_id AND request_id=NEW.request_id) THEN
   RAISE EXCEPTION 'operation_request_stopped' USING ERRCODE='P0058';
  END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER operation_request_fences_insert_guard BEFORE INSERT ON operation_request_fences FOR EACH ROW EXECUTE FUNCTION zhixu_guard_operation_recovery();
CREATE TRIGGER operation_request_fences_append_only BEFORE UPDATE OR DELETE ON operation_request_fences FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER operation_request_fences_no_truncate BEFORE TRUNCATE ON operation_request_fences FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER sales_fulfillment_requests_recovery_guard BEFORE INSERT ON sales_fulfillment_requests FOR EACH ROW EXECUTE FUNCTION zhixu_guard_operation_recovery();
CREATE TRIGGER sales_fulfillment_requests_append_only BEFORE UPDATE OR DELETE ON sales_fulfillment_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER sales_fulfillment_requests_no_truncate BEFORE TRUNCATE ON sales_fulfillment_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER settlement_requests_recovery_guard BEFORE INSERT ON settlement_requests FOR EACH ROW EXECUTE FUNCTION zhixu_guard_operation_recovery();
CREATE TRIGGER settlement_requests_append_only BEFORE UPDATE OR DELETE ON settlement_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER settlement_requests_no_truncate BEFORE TRUNCATE ON settlement_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
