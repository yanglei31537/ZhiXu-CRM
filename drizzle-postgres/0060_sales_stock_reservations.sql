-- Candidate only: sales-order-owned stock reservations. No legacy balances are repaired.
-- Facts and request receipts may be inserted in either order inside one transaction.
DO $migration$
BEGIN
 BEGIN
  LOCK TABLE inventory_balances,orders,order_items,sales_shipments,sales_shipment_lines,
   sales_fulfillment_requests,inventory_documents,inventory_document_lines,inventory_movements
   IN ACCESS EXCLUSIVE MODE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION '请暂停库存及订单操作后重试预占升级，原数据未修改。' USING ERRCODE='P0060',DETAIL='sales_reservation_upgrade_busy';
 END;
 IF EXISTS(SELECT 1 FROM inventory_balances WHERE quantity_reserved IS DISTINCT FROM 0::numeric) THEN
  RAISE EXCEPTION '现有预占数量没有可核对的订单归属，不能自动认领或清零，请先核对。' USING ERRCODE='P0060',DETAIL='sales_reservation_legacy_unowned';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='sales_fulfillment_requests'::regclass AND conname='sales_fulfillment_requests_action_check') THEN
  RAISE EXCEPTION 'Existing sales fulfillment action constraint is missing' USING ERRCODE='23514';
 END IF;
 ALTER TABLE sales_fulfillment_requests DROP CONSTRAINT sales_fulfillment_requests_action_check;
 ALTER TABLE sales_fulfillment_requests ADD CONSTRAINT sales_fulfillment_requests_action_check CHECK(action IN('bind_product','ship','reserve_stock','release_stock'));
 ALTER TABLE sales_fulfillment_requests ADD COLUMN creation_transaction_id bigint NOT NULL DEFAULT 0;
 ALTER TABLE sales_fulfillment_requests ALTER COLUMN creation_transaction_id SET DEFAULT txid_current();
 ALTER TABLE sales_shipments ADD COLUMN creation_transaction_id bigint NOT NULL DEFAULT 0;
 ALTER TABLE sales_shipments ALTER COLUMN creation_transaction_id SET DEFAULT txid_current();
 CREATE UNIQUE INDEX sales_shipment_lines_reservation_source_uidx ON sales_shipment_lines(id,company_id);

 CREATE TABLE sales_stock_reservations (
  id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),order_id integer NOT NULL,
  order_item_id integer NOT NULL,balance_id integer NOT NULL,warehouse_id integer NOT NULL,product_id integer NOT NULL,
  batch_number text NOT NULL DEFAULT '',quantity numeric(20,6) NOT NULL,
  unit text NOT NULL,product_code text NOT NULL,product_name text NOT NULL,reason text NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),request_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),creation_transaction_id bigint NOT NULL DEFAULT txid_current(),
  CONSTRAINT sales_stock_reservations_order_fk FOREIGN KEY(order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT sales_stock_reservations_line_fk FOREIGN KEY(order_item_id,order_id,company_id,product_id) REFERENCES order_items(id,order_id,company_id,product_id),
  CONSTRAINT sales_stock_reservations_balance_fk FOREIGN KEY(balance_id,company_id) REFERENCES inventory_balances(id,company_id),
  CONSTRAINT sales_stock_reservations_warehouse_fk FOREIGN KEY(warehouse_id,company_id) REFERENCES warehouses(id,company_id),
  CONSTRAINT sales_stock_reservations_product_fk FOREIGN KEY(product_id,company_id) REFERENCES products(id,company_id),
  CONSTRAINT sales_stock_reservations_member_fk FOREIGN KEY(company_id,actor_user_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT sales_stock_reservations_request_fk FOREIGN KEY(company_id,request_id) REFERENCES sales_fulfillment_requests(company_id,request_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT sales_stock_reservations_values_check CHECK(quantity>0 AND quantity<100000000000000 AND char_length(btrim(unit)) BETWEEN 1 AND 50
   AND char_length(btrim(product_code)) BETWEEN 1 AND 100 AND char_length(btrim(product_name)) BETWEEN 1 AND 500
   AND char_length(btrim(reason)) BETWEEN 4 AND 500 AND request_id~'^[A-Za-z0-9_-]{8,100}$' AND char_length(batch_number)<=100)
 );
 CREATE UNIQUE INDEX sales_stock_reservations_id_company_uidx ON sales_stock_reservations(id,company_id);
 CREATE UNIQUE INDEX sales_stock_reservations_request_line_uidx ON sales_stock_reservations(company_id,request_id,order_item_id,balance_id);
 CREATE INDEX sales_stock_reservations_balance_idx ON sales_stock_reservations(company_id,balance_id,id);
 CREATE INDEX sales_stock_reservations_order_idx ON sales_stock_reservations(company_id,order_id,order_item_id,id);
 CREATE INDEX sales_stock_reservations_created_idx ON sales_stock_reservations(company_id,created_at DESC,id DESC);
 CREATE TABLE sales_stock_reservation_events (
  id serial PRIMARY KEY,company_id integer NOT NULL REFERENCES companies(id),reservation_id integer NOT NULL,
  event_type text NOT NULL,quantity numeric(20,6) NOT NULL,shipment_line_id integer,
  reason text NOT NULL,actor_user_id integer NOT NULL REFERENCES users(id),request_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),creation_transaction_id bigint NOT NULL DEFAULT txid_current(),
  CONSTRAINT sales_stock_reservation_events_source_fk FOREIGN KEY(reservation_id,company_id) REFERENCES sales_stock_reservations(id,company_id),
  CONSTRAINT sales_stock_reservation_events_shipment_fk FOREIGN KEY(shipment_line_id,company_id) REFERENCES sales_shipment_lines(id,company_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT sales_stock_reservation_events_member_fk FOREIGN KEY(company_id,actor_user_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT sales_stock_reservation_events_request_fk FOREIGN KEY(company_id,request_id) REFERENCES sales_fulfillment_requests(company_id,request_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT sales_stock_reservation_events_values_check CHECK(quantity>0 AND quantity<100000000000000 AND char_length(btrim(reason)) BETWEEN 4 AND 500
   AND request_id~'^[A-Za-z0-9_-]{8,100}$' AND ((event_type='release' AND shipment_line_id IS NULL) OR(event_type='consume' AND shipment_line_id IS NOT NULL)))
 );
 CREATE UNIQUE INDEX sales_stock_reservation_events_request_uidx ON sales_stock_reservation_events(company_id,request_id,reservation_id);
 CREATE INDEX sales_stock_reservation_events_source_idx ON sales_stock_reservation_events(company_id,reservation_id,id);
 CREATE INDEX sales_stock_reservation_events_shipment_idx ON sales_stock_reservation_events(company_id,shipment_line_id) WHERE shipment_line_id IS NOT NULL;

 CREATE FUNCTION zhixu_reservation_remaining(cid integer,rid integer) RETURNS numeric LANGUAGE sql STABLE AS $fn$
  SELECT r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0)
  FROM sales_stock_reservations r WHERE r.company_id=cid AND r.id=rid
 $fn$;
 CREATE FUNCTION zhixu_reservation_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE r sales_stock_reservations%ROWTYPE; o orders%ROWTYPE; b inventory_balances%ROWTYPE; p products%ROWTYPE; w warehouses%ROWTYPE; cutoff date;
 BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),NEW.company_id);
  IF NEW.creation_transaction_id IS DISTINCT FROM txid_current() OR NEW.created_at IS DISTINCT FROM now() THEN
   RAISE EXCEPTION 'Reservation facts must retain their actual transaction and operation time' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='sales_stock_reservations' THEN
   SELECT * INTO o FROM orders WHERE company_id=NEW.company_id AND id=NEW.order_id FOR UPDATE;
   SELECT * INTO b FROM inventory_balances WHERE company_id=NEW.company_id AND id=NEW.balance_id FOR UPDATE;
   SELECT * INTO p FROM products WHERE company_id=NEW.company_id AND id=NEW.product_id FOR SHARE;
   SELECT * INTO w FROM warehouses WHERE company_id=NEW.company_id AND id=NEW.warehouse_id FOR SHARE;
   IF o.id IS NULL OR o.migration_mode IS DISTINCT FROM 'live' OR NOT COALESCE(o.status IN('stored','completed'),false)
    OR b.id IS NULL OR b.warehouse_id IS DISTINCT FROM NEW.warehouse_id OR b.product_id IS DISTINCT FROM NEW.product_id OR b.batch_number IS DISTINCT FROM NEW.batch_number
    OR p.id IS NULL OR p.status IS DISTINCT FROM 'active' OR p.unit IS DISTINCT FROM NEW.unit OR p.code IS DISTINCT FROM NEW.product_code OR p.name IS DISTINCT FROM NEW.product_name
    OR w.id IS NULL OR w.status IS DISTINCT FROM 'active' OR ((w.batch_managed=1) IS DISTINCT FROM (char_length(btrim(NEW.batch_number))>0))
    OR NOT EXISTS(SELECT 1 FROM order_items l WHERE l.company_id=NEW.company_id AND l.id=NEW.order_item_id AND l.order_id=NEW.order_id AND l.product_id=NEW.product_id AND l.unit=NEW.unit) THEN
    RAISE EXCEPTION 'Reservation requires an active live order line and its exact warehouse product batch and unit' USING ERRCODE='23514'; END IF;
   SELECT max(cutoff_date) INTO cutoff FROM inventory_openings WHERE company_id=NEW.company_id AND warehouse_id=NEW.warehouse_id AND status IN('approved','reversed');
   IF cutoff IS NOT NULL AND (NEW.created_at AT TIME ZONE 'Asia/Shanghai')::date<=cutoff THEN
    RAISE EXCEPTION 'Reservation operation must be after the warehouse opening cutoff' USING ERRCODE='23514'; END IF;
  ELSE
   SELECT * INTO r FROM sales_stock_reservations WHERE company_id=NEW.company_id AND id=NEW.reservation_id;
   IF r.id IS NULL THEN RAISE EXCEPTION 'Reservation event requires an original same-company reservation' USING ERRCODE='23514'; END IF;
   PERFORM id FROM orders WHERE company_id=r.company_id AND id=r.order_id FOR UPDATE;
   PERFORM id FROM inventory_balances WHERE company_id=r.company_id AND id=r.balance_id FOR UPDATE;
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER sales_reservation_insert_guard BEFORE INSERT ON sales_stock_reservations FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_insert_guard();
 CREATE TRIGGER sales_reservation_event_insert_guard BEFORE INSERT ON sales_stock_reservation_events FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_insert_guard();
 CREATE TRIGGER sales_reservations_append_only BEFORE UPDATE OR DELETE ON sales_stock_reservations FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
 CREATE TRIGGER sales_reservations_no_truncate BEFORE TRUNCATE ON sales_stock_reservations FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
 CREATE TRIGGER sales_reservation_events_append_only BEFORE UPDATE OR DELETE ON sales_stock_reservation_events FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
 CREATE TRIGGER sales_reservation_events_no_truncate BEFORE TRUNCATE ON sales_stock_reservation_events FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();

 CREATE FUNCTION zhixu_validate_reservation_balance(cid integer,bid integer) RETURNS void LANGUAGE plpgsql AS $fn$
 DECLARE b inventory_balances%ROWTYPE; active_qty numeric;
 BEGIN
  SELECT * INTO b FROM inventory_balances WHERE company_id=cid AND id=bid;
  SELECT COALESCE(SUM(zhixu_reservation_remaining(cid,id)),0) INTO active_qty FROM sales_stock_reservations WHERE company_id=cid AND balance_id=bid;
  IF b.id IS NULL THEN
   IF active_qty<>0 THEN RAISE EXCEPTION 'Reserved balance cannot disappear' USING ERRCODE='23514'; END IF; RETURN;
  END IF;
  IF b.quantity_reserved IS DISTINCT FROM active_qty OR NOT COALESCE(active_qty>=0 AND active_qty<100000000000000,false)
   OR (active_qty>0 AND NOT COALESCE(b.quantity_on_hand>=active_qty AND b.quantity_on_hand<100000000000000,false)) THEN
   RAISE EXCEPTION 'Reserved balance must equal order-owned active reservations and cannot exceed stock on hand' USING ERRCODE='23514'; END IF;
 END $fn$;
 CREATE FUNCTION zhixu_validate_reservation_order(cid integer,oid integer) RETURNS void LANGUAGE plpgsql AS $fn$
 DECLARE o orders%ROWTYPE; r record;
 BEGIN
  IF NOT EXISTS(SELECT 1 FROM sales_stock_reservations WHERE company_id=cid AND order_id=oid) THEN RETURN; END IF;
  SELECT * INTO o FROM orders WHERE company_id=cid AND id=oid;
  IF EXISTS(SELECT 1 FROM sales_stock_reservations a LEFT JOIN LATERAL
    (SELECT COALESCE(SUM(e.quantity),0) AS used FROM sales_stock_reservation_events e WHERE e.company_id=a.company_id AND e.reservation_id=a.id) consumed ON true
    WHERE a.company_id=cid AND a.order_id=oid AND (consumed.used>a.quantity OR consumed.used<0)) THEN
   RAISE EXCEPTION 'Reservation cannot be over-released or over-consumed' USING ERRCODE='23514'; END IF;
  IF (o.id IS NULL OR o.migration_mode IS DISTINCT FROM 'live' OR NOT COALESCE(o.status IN('stored','completed'),false))
   AND EXISTS(SELECT 1 FROM sales_stock_reservations a WHERE a.company_id=cid AND a.order_id=oid AND zhixu_reservation_remaining(cid,a.id)>0) THEN
   RAISE EXCEPTION 'Release reservations before cancelling or changing the source order state' USING ERRCODE='23514'; END IF;
  -- One warehouse/product/batch can serve many order lines. Validate each balance once.
  FOR r IN SELECT DISTINCT balance_id FROM sales_stock_reservations WHERE company_id=cid AND order_id=oid LOOP
   PERFORM zhixu_validate_reservation_balance(cid,r.balance_id);
  END LOOP;
  IF EXISTS(WITH active AS (SELECT a.order_item_id,SUM(a.quantity-COALESCE(e.used,0)) AS reserved
    FROM sales_stock_reservations a LEFT JOIN LATERAL (SELECT SUM(x.quantity) AS used FROM sales_stock_reservation_events x WHERE x.company_id=a.company_id AND x.reservation_id=a.id) e ON true
    WHERE a.company_id=cid AND a.order_id=oid GROUP BY a.order_item_id)
    SELECT 1 FROM active a JOIN order_items l ON l.company_id=cid AND l.order_id=oid AND l.id=a.order_item_id
    WHERE a.reserved>0 AND a.reserved+COALESCE((SELECT SUM(s.quantity) FROM sales_shipment_lines s WHERE s.company_id=cid AND s.order_item_id=l.id),0)>l.quantity) THEN
   RAISE EXCEPTION 'Original order quantity must cover shipped and outstanding reserved quantities' USING ERRCODE='23514'; END IF;
 END $fn$;
 CREATE FUNCTION zhixu_validate_reservation_request(cid integer,rkey text) RETURNS void LANGUAGE plpgsql AS $fn$
 DECLARE req sales_fulfillment_requests%ROWTYPE; r sales_stock_reservations%ROWTYPE; e sales_stock_reservation_events%ROWTYPE;
  sl sales_shipment_lines%ROWTYPE; sh sales_shipments%ROWTYPE; n integer;
 BEGIN
  SELECT * INTO req FROM sales_fulfillment_requests WHERE company_id=cid AND request_id=rkey;
  IF NOT EXISTS(SELECT 1 FROM sales_stock_reservations WHERE company_id=cid AND request_id=rkey)
   AND NOT EXISTS(SELECT 1 FROM sales_stock_reservation_events WHERE company_id=cid AND request_id=rkey)
   AND (req.id IS NULL OR req.action NOT IN('reserve_stock','release_stock')) THEN RETURN; END IF;
  IF req.id IS NULL OR req.creation_transaction_id IS DISTINCT FROM txid_current() OR req.request_hash!~'^[a-f0-9]{64}$'
   OR NOT COALESCE(jsonb_typeof(req.response_json->'order')='object' AND req.response_json->'order'->>'id'=req.order_id::text
    AND (req.response_json->'order'->>'revision')~'^[1-9][0-9]{0,9}$',false) THEN
   RAISE EXCEPTION 'Reservation requires its actual same-transaction durable request receipt' USING ERRCODE='23514'; END IF;
  IF (req.response_json->'order'->>'revision')::bigint>(SELECT revision FROM orders WHERE company_id=cid AND id=req.order_id) THEN
   RAISE EXCEPTION 'Reservation receipt cannot invent a future order revision' USING ERRCODE='23514'; END IF;
  FOR r IN SELECT * FROM sales_stock_reservations WHERE company_id=cid AND request_id=rkey LOOP
   IF req.action IS DISTINCT FROM 'reserve_stock' OR req.order_id IS DISTINCT FROM r.order_id OR req.actor_user_id IS DISTINCT FROM r.actor_user_id
    OR r.creation_transaction_id IS DISTINCT FROM req.creation_transaction_id THEN
    RAISE EXCEPTION 'Reservation actor source order and request must agree' USING ERRCODE='23514'; END IF;
  END LOOP;
  FOR e IN SELECT * FROM sales_stock_reservation_events WHERE company_id=cid AND request_id=rkey LOOP
   SELECT * INTO r FROM sales_stock_reservations WHERE company_id=cid AND id=e.reservation_id;
   IF req.actor_user_id IS DISTINCT FROM e.actor_user_id OR req.order_id IS DISTINCT FROM r.order_id OR e.creation_transaction_id IS DISTINCT FROM req.creation_transaction_id
    OR req.action IS DISTINCT FROM (CASE WHEN e.event_type='consume' THEN 'ship' ELSE 'release_stock' END) THEN
    RAISE EXCEPTION 'Reservation event actor source order and request must agree' USING ERRCODE='23514'; END IF;
   IF e.event_type='consume' THEN
    SELECT * INTO sl FROM sales_shipment_lines WHERE company_id=cid AND id=e.shipment_line_id;
    SELECT * INTO sh FROM sales_shipments WHERE company_id=cid AND id=sl.shipment_id;
    IF sl.id IS NULL OR sh.id IS NULL OR sh.creation_transaction_id IS DISTINCT FROM req.creation_transaction_id
     OR sl.order_id IS DISTINCT FROM r.order_id OR sl.order_item_id IS DISTINCT FROM r.order_item_id OR sl.product_id IS DISTINCT FROM r.product_id
     OR sl.batch_number IS DISTINCT FROM r.batch_number OR sh.warehouse_id IS DISTINCT FROM r.warehouse_id
     OR sh.created_by_user_id IS DISTINCT FROM req.actor_user_id OR req.response_json->'shipment'->>'id' IS DISTINCT FROM sh.id::text
     OR sh.business_date<(r.created_at AT TIME ZONE 'Asia/Shanghai')::date
     OR COALESCE((SELECT SUM(x.quantity) FROM sales_stock_reservation_events x WHERE x.company_id=cid AND x.shipment_line_id=sl.id),0)>sl.quantity
     OR NOT EXISTS(SELECT 1 FROM inventory_documents d JOIN inventory_document_lines dl ON dl.document_id=d.id AND dl.company_id=d.company_id
       WHERE d.company_id=cid AND d.id=sh.inventory_document_id AND d.document_type='sales_issue' AND d.status='posted' AND d.warehouse_id=r.warehouse_id
        AND d.business_date=sh.business_date AND d.reference_entity_type='order' AND d.reference_entity_id=r.order_id::text AND d.created_by_user_id=req.actor_user_id
        AND dl.id=sl.inventory_document_line_id AND dl.product_id=r.product_id AND dl.batch_number=r.batch_number AND dl.quantity=sl.quantity AND dl.unit_cost=sl.unit_cost)
     OR (SELECT count(*) FROM inventory_movements m WHERE m.company_id=cid AND m.document_id=sl.inventory_document_id AND m.document_line_id=sl.inventory_document_line_id)<>1
     OR (SELECT count(*) FROM inventory_movements m WHERE m.company_id=cid AND m.document_id=sl.inventory_document_id AND m.document_line_id=sl.inventory_document_line_id
       AND m.warehouse_id=r.warehouse_id AND m.product_id=r.product_id AND m.batch_number=r.batch_number AND m.movement_type='sales_out'
       AND m.business_date=sh.business_date AND m.quantity_delta=-sl.quantity AND m.unit_cost=sl.unit_cost AND m.reversal_of_id IS NULL AND m.created_by_user_id=req.actor_user_id)<>1
     OR EXISTS(SELECT 1 FROM inventory_movements original JOIN inventory_movements reversal ON reversal.reversal_of_id=original.id
       WHERE original.company_id=cid AND original.document_id=sl.inventory_document_id AND original.document_line_id=sl.inventory_document_line_id) THEN
     RAISE EXCEPTION 'Consumption must refer to a genuine new shipment of the same order line warehouse product and batch' USING ERRCODE='23514'; END IF;
   END IF;
  END LOOP;
  IF req.action='reserve_stock' THEN
   SELECT count(*) INTO n FROM sales_stock_reservations WHERE company_id=cid AND request_id=rkey;
   IF n NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Reserve request requires 1-100 original reservation rows' USING ERRCODE='23514'; END IF;
  ELSIF req.action='release_stock' THEN
   SELECT count(*) INTO n FROM sales_stock_reservation_events WHERE company_id=cid AND request_id=rkey;
   IF n NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Release request requires 1-100 release events' USING ERRCODE='23514'; END IF;
  END IF;
  PERFORM zhixu_validate_reservation_order(cid,req.order_id);
 END $fn$;

 CREATE FUNCTION zhixu_reservation_final() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE r sales_stock_reservations%ROWTYPE; oid integer; bid integer;
 BEGIN
  IF TG_TABLE_NAME='sales_stock_reservations' THEN
   PERFORM zhixu_validate_reservation_request(NEW.company_id,NEW.request_id);
  ELSIF TG_TABLE_NAME='sales_stock_reservation_events' THEN
   PERFORM zhixu_validate_reservation_request(NEW.company_id,NEW.request_id);
  ELSIF TG_TABLE_NAME='sales_fulfillment_requests' THEN
   PERFORM zhixu_validate_reservation_request(NEW.company_id,NEW.request_id);
  ELSIF TG_TABLE_NAME='inventory_balances' THEN
   IF TG_OP='DELETE' THEN PERFORM zhixu_validate_reservation_balance(OLD.company_id,OLD.id);
   ELSE PERFORM zhixu_validate_reservation_balance(NEW.company_id,NEW.id); END IF;
  ELSE
   IF TG_TABLE_NAME='orders' THEN oid:=NEW.id; ELSE oid:=NEW.order_id; END IF;
   PERFORM zhixu_validate_reservation_order(NEW.company_id,oid);
  END IF;
  RETURN NULL;
 END $fn$;
 CREATE CONSTRAINT TRIGGER sales_reservation_final AFTER INSERT ON sales_stock_reservations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_event_final AFTER INSERT ON sales_stock_reservation_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_request_final AFTER INSERT ON sales_fulfillment_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_balance_final AFTER INSERT OR UPDATE OR DELETE ON inventory_balances DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_order_final AFTER UPDATE ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_order_line_final AFTER INSERT OR UPDATE ON order_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_shipment_final AFTER INSERT OR UPDATE ON sales_shipment_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_final();

 CREATE FUNCTION zhixu_reservation_balance_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF TG_OP='UPDATE' THEN
   IF NEW.quantity_reserved IS DISTINCT FROM OLD.quantity_reserved AND NEW.revision IS DISTINCT FROM OLD.revision+1 THEN
    RAISE EXCEPTION 'A reservation cache change must increment the balance revision exactly once' USING ERRCODE='23514'; END IF;
   IF ROW(NEW.id,NEW.company_id,NEW.warehouse_id,NEW.product_id,NEW.batch_number) IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.warehouse_id,OLD.product_id,OLD.batch_number)
    AND EXISTS(SELECT 1 FROM sales_stock_reservations WHERE company_id=OLD.company_id AND balance_id=OLD.id) THEN
    RAISE EXCEPTION 'Reserved balance identity cannot be reassigned' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER sales_reservation_balance_guard BEFORE UPDATE ON inventory_balances FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_balance_guard();
 CREATE FUNCTION zhixu_reservation_source_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE cid integer; oid integer; active_qty numeric;
 BEGIN
  cid:=OLD.company_id;
  IF TG_TABLE_NAME='orders' THEN oid:=OLD.id; ELSE oid:=OLD.order_id; END IF;
  IF NOT EXISTS(SELECT 1 FROM sales_stock_reservations WHERE company_id=cid AND order_id=oid) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Reservation source records must be retained' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='order_items' THEN
   IF EXISTS(SELECT 1 FROM sales_stock_reservations WHERE company_id=cid AND order_item_id=OLD.id)
    AND ROW(NEW.id,NEW.company_id,NEW.order_id,NEW.product_id,NEW.unit) IS DISTINCT FROM ROW(OLD.id,OLD.company_id,OLD.order_id,OLD.product_id,OLD.unit) THEN
    RAISE EXCEPTION 'Reservation source line identity product and unit cannot be replaced' USING ERRCODE='23514'; END IF;
   SELECT COALESCE(SUM(zhixu_reservation_remaining(cid,id)),0) INTO active_qty FROM sales_stock_reservations WHERE company_id=cid AND order_item_id=OLD.id;
   IF active_qty>0 AND ROW(NEW.quantity,NEW.product_code,NEW.product_name,NEW.unit,NEW.unit_price,NEW.tax_rate,NEW.amount_excluding_tax,NEW.tax_amount,NEW.amount_including_tax)
     IS DISTINCT FROM ROW(OLD.quantity,OLD.product_code,OLD.product_name,OLD.unit,OLD.unit_price,OLD.tax_rate,OLD.amount_excluding_tax,OLD.tax_amount,OLD.amount_including_tax) THEN
    RAISE EXCEPTION 'Release outstanding reservations before correcting the original order line' USING ERRCODE='23514'; END IF;
  ELSE
   IF ROW(NEW.id,NEW.company_id) IS DISTINCT FROM ROW(OLD.id,OLD.company_id) THEN RAISE EXCEPTION 'Reservation source order cannot be reassigned' USING ERRCODE='23514'; END IF;
   SELECT COALESCE(SUM(zhixu_reservation_remaining(cid,id)),0) INTO active_qty FROM sales_stock_reservations WHERE company_id=cid AND order_id=oid;
   IF active_qty>0 AND ROW(NEW.customer_id,NEW.customer_group_id,NEW.org_unit_id,NEW.order_date,NEW.amount_excluding_tax,NEW.tax_amount,NEW.amount_including_tax,NEW.tax_rate)
     IS DISTINCT FROM ROW(OLD.customer_id,OLD.customer_group_id,OLD.org_unit_id,OLD.order_date,OLD.amount_excluding_tax,OLD.tax_amount,OLD.amount_including_tax,OLD.tax_rate) THEN
    RAISE EXCEPTION 'Release outstanding reservations before correcting the original order' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER sales_reservation_order_guard BEFORE UPDATE OR DELETE ON orders FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_source_guard();
 CREATE TRIGGER sales_reservation_line_guard BEFORE UPDATE OR DELETE ON order_items FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_source_guard();
 CREATE FUNCTION zhixu_reservation_transaction_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF TG_OP='INSERT' THEN
   IF NEW.creation_transaction_id IS DISTINCT FROM txid_current() THEN RAISE EXCEPTION 'New sales facts must retain their actual creation transaction' USING ERRCODE='23514'; END IF;
  ELSIF NEW.creation_transaction_id IS DISTINCT FROM OLD.creation_transaction_id THEN
   RAISE EXCEPTION 'Sales fact creation transaction cannot be changed' USING ERRCODE='23514';
  END IF; RETURN NEW;
 END $fn$;
 CREATE TRIGGER sales_reservation_request_transaction_guard BEFORE INSERT OR UPDATE ON sales_fulfillment_requests FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_transaction_guard();
 CREATE TRIGGER sales_reservation_shipment_transaction_guard BEFORE INSERT OR UPDATE ON sales_shipments FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_transaction_guard();

 CREATE FUNCTION zhixu_reservation_protected_document(cid integer,did integer) RETURNS boolean LANGUAGE sql STABLE AS $fn$
  SELECT EXISTS(SELECT 1 FROM sales_stock_reservation_events e JOIN sales_shipment_lines l ON l.company_id=e.company_id AND l.id=e.shipment_line_id WHERE e.company_id=cid AND l.inventory_document_id=did)
 $fn$;
 CREATE FUNCTION zhixu_reservation_shipment_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE old_doc integer; new_doc integer; cid integer; sh sales_shipments%ROWTYPE;
 BEGIN
  IF TG_OP<>'INSERT' THEN
   IF TG_TABLE_NAME='inventory_documents' THEN old_doc:=OLD.id;
   ELSIF TG_TABLE_NAME IN('sales_shipments','sales_shipment_lines') THEN old_doc:=OLD.inventory_document_id;
   ELSE old_doc:=OLD.document_id; END IF;
   IF zhixu_reservation_protected_document(OLD.company_id,old_doc) THEN
    RAISE EXCEPTION 'Consumed reservation shipment and original stock history cannot be changed or removed' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='inventory_documents' THEN new_doc:=NEW.id;
  ELSIF TG_TABLE_NAME IN('sales_shipments','sales_shipment_lines') THEN new_doc:=NEW.inventory_document_id;
  ELSE new_doc:=NEW.document_id; END IF;
  IF TG_TABLE_NAME='inventory_movements' THEN
   IF NEW.reversal_of_id IS NOT NULL AND EXISTS(SELECT 1 FROM inventory_movements m WHERE m.id=NEW.reversal_of_id AND zhixu_reservation_protected_document(m.company_id,m.document_id)) THEN
    RAISE EXCEPTION 'Consumed shipment requires a genuine sales return, not a generic reversal' USING ERRCODE='23514'; END IF;
  END IF;
  IF zhixu_reservation_protected_document(NEW.company_id,new_doc) THEN
   SELECT * INTO sh FROM sales_shipments WHERE company_id=NEW.company_id AND inventory_document_id=new_doc;
   IF TG_OP<>'INSERT' OR sh.creation_transaction_id IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'Cannot append or reassign stock to a previously consumed shipment' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER sales_reservation_shipment_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_shipments FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_shipment_guard();
 CREATE TRIGGER sales_reservation_shipment_line_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_shipment_lines FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_shipment_guard();
 CREATE TRIGGER sales_reservation_document_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_documents FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_shipment_guard();
 CREATE TRIGGER sales_reservation_document_line_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_document_lines FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_shipment_guard();
 CREATE TRIGGER sales_reservation_movement_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_shipment_guard();
 CREATE FUNCTION zhixu_reservation_stock_final() RETURNS trigger LANGUAGE plpgsql AS $fn$
 DECLARE did integer; item record;
 BEGIN
  IF TG_TABLE_NAME='inventory_documents' THEN did:=NEW.id; ELSE did:=NEW.document_id; END IF;
  FOR item IN SELECT DISTINCT e.request_id FROM sales_stock_reservation_events e JOIN sales_shipment_lines l ON l.id=e.shipment_line_id AND l.company_id=e.company_id
   WHERE e.company_id=NEW.company_id AND l.inventory_document_id=did LOOP
   PERFORM zhixu_validate_reservation_request(NEW.company_id,item.request_id);
  END LOOP;
  RETURN NULL;
 END $fn$;
 CREATE CONSTRAINT TRIGGER sales_reservation_stock_document_final AFTER INSERT ON inventory_documents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_stock_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_stock_line_final AFTER INSERT ON inventory_document_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_stock_final();
 CREATE CONSTRAINT TRIGGER sales_reservation_stock_movement_final AFTER INSERT ON inventory_movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_stock_final();
 CREATE FUNCTION zhixu_reservation_catalog_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF TG_TABLE_NAME='products' THEN
   IF NEW.unit IS DISTINCT FROM OLD.unit AND EXISTS(SELECT 1 FROM sales_stock_reservations WHERE company_id=OLD.company_id AND product_id=OLD.id) THEN
    RAISE EXCEPTION 'Reserved product unit cannot be changed; retain the original product identity' USING ERRCODE='23514'; END IF;
  ELSE
   IF NEW.batch_managed IS DISTINCT FROM OLD.batch_managed AND EXISTS(SELECT 1 FROM sales_stock_reservations WHERE company_id=OLD.company_id AND warehouse_id=OLD.id) THEN
    RAISE EXCEPTION 'Reserved warehouse batch identity cannot be changed' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
 END $fn$;
 CREATE TRIGGER sales_reservation_product_unit_guard BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_catalog_guard();
 CREATE TRIGGER sales_reservation_warehouse_batch_guard BEFORE UPDATE ON warehouses FOR EACH ROW EXECUTE FUNCTION zhixu_reservation_catalog_guard();
 CREATE FUNCTION zhixu_reservation_related_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF EXISTS(SELECT 1 FROM sales_stock_reservations) THEN RAISE EXCEPTION 'Reservation sources and stock records cannot be truncated' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END $fn$;
 CREATE TRIGGER sales_reservation_orders_no_truncate BEFORE TRUNCATE ON orders FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
 CREATE TRIGGER sales_reservation_items_no_truncate BEFORE TRUNCATE ON order_items FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
 CREATE TRIGGER sales_reservation_balances_no_truncate BEFORE TRUNCATE ON inventory_balances FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
 CREATE TRIGGER sales_reservation_shipments_no_truncate BEFORE TRUNCATE ON sales_shipments FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
 CREATE TRIGGER sales_reservation_shipment_lines_no_truncate BEFORE TRUNCATE ON sales_shipment_lines FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
 CREATE TRIGGER sales_reservation_documents_no_truncate BEFORE TRUNCATE ON inventory_documents FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
 CREATE TRIGGER sales_reservation_document_lines_no_truncate BEFORE TRUNCATE ON inventory_document_lines FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
 CREATE TRIGGER sales_reservation_movements_no_truncate BEFORE TRUNCATE ON inventory_movements FOR EACH STATEMENT EXECUTE FUNCTION zhixu_reservation_related_no_truncate();
END
$migration$;
