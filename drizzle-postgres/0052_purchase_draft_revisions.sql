ALTER TABLE purchase_requests DROP CONSTRAINT purchase_requests_action_check;
ALTER TABLE purchase_requests ADD CONSTRAINT purchase_requests_action_check CHECK (action IN ('create','approve','receive','cancel','update_draft','copy'));
--> statement-breakpoint
CREATE TABLE purchase_order_versions (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 purchase_order_id integer NOT NULL,
 revision integer NOT NULL,
 action text NOT NULL,
 reason text NOT NULL DEFAULT '',
 actor_user_id integer NOT NULL REFERENCES users(id),
 request_id text NOT NULL,
 snapshot_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT purchase_order_versions_order_company_fk FOREIGN KEY(purchase_order_id,company_id) REFERENCES purchase_orders(id,company_id),
 CONSTRAINT purchase_order_versions_revision_check CHECK(revision>0),
 CONSTRAINT purchase_order_versions_action_check CHECK(action IN ('baseline','create','approve','receive','cancel','update_draft','copy')),
 CONSTRAINT purchase_order_versions_snapshot_check CHECK(jsonb_typeof(snapshot_json)='object'
  AND (snapshot_json->>'id') IS NOT DISTINCT FROM purchase_order_id::text
  AND (snapshot_json->>'revision') IS NOT DISTINCT FROM revision::text
  AND jsonb_typeof(snapshot_json->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(snapshot_json->'lines') BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX purchase_order_versions_revision_uidx ON purchase_order_versions(purchase_order_id,company_id,revision);
CREATE INDEX purchase_order_versions_company_idx ON purchase_order_versions(company_id,purchase_order_id);
--> statement-breakpoint
CREATE TABLE purchase_order_copies (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 purchase_order_id integer NOT NULL,
 source_order_id integer NOT NULL,
 source_revision integer NOT NULL,
 reason text NOT NULL,
 actor_user_id integer NOT NULL REFERENCES users(id),
 request_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT purchase_order_copies_order_company_fk FOREIGN KEY(purchase_order_id,company_id) REFERENCES purchase_orders(id,company_id),
 CONSTRAINT purchase_order_copies_source_version_fk FOREIGN KEY(source_order_id,company_id,source_revision) REFERENCES purchase_order_versions(purchase_order_id,company_id,revision),
 CONSTRAINT purchase_order_copies_source_check CHECK(purchase_order_id<>source_order_id AND source_revision>0),
 CONSTRAINT purchase_order_copies_reason_check CHECK(char_length(btrim(reason)) BETWEEN 4 AND 500)
);
CREATE UNIQUE INDEX purchase_order_copies_target_uidx ON purchase_order_copies(purchase_order_id,company_id);
CREATE INDEX purchase_order_copies_source_idx ON purchase_order_copies(source_order_id,company_id,source_revision);
--> statement-breakpoint
CREATE TRIGGER purchase_order_versions_append_only BEFORE UPDATE OR DELETE ON purchase_order_versions FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER purchase_order_versions_no_truncate BEFORE TRUNCATE ON purchase_order_versions FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER purchase_order_copies_append_only BEFORE UPDATE OR DELETE ON purchase_order_copies FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER purchase_order_copies_no_truncate BEFORE TRUNCATE ON purchase_order_copies FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER purchase_requests_append_only BEFORE UPDATE OR DELETE ON purchase_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER purchase_requests_no_truncate BEFORE TRUNCATE ON purchase_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_purchase_line_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent purchase_orders%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' AND ROW(NEW.company_id,NEW.purchase_order_id,NEW.id) IS DISTINCT FROM ROW(OLD.company_id,OLD.purchase_order_id,OLD.id) THEN
  RAISE EXCEPTION 'Purchase line identity cannot be reassigned' USING ERRCODE='23514';
 END IF;
 IF TG_OP='UPDATE' AND ROW(NEW.product_id,NEW.line_number,NEW.product_code,NEW.product_name,NEW.unit,NEW.quantity,NEW.unit_price,NEW.tax_rate,NEW.amount_excluding_tax,NEW.tax_amount,NEW.amount_including_tax,NEW.notes)
   IS NOT DISTINCT FROM ROW(OLD.product_id,OLD.line_number,OLD.product_code,OLD.product_name,OLD.unit,OLD.quantity,OLD.unit_price,OLD.tax_rate,OLD.amount_excluding_tax,OLD.tax_amount,OLD.amount_including_tax,OLD.notes) THEN RETURN NEW; END IF;
 SELECT * INTO parent FROM purchase_orders WHERE id=OLD.purchase_order_id AND company_id=OLD.company_id FOR UPDATE;
 IF parent.status<>'draft' OR parent.approved_by_user_id IS NOT NULL OR parent.approved_at IS NOT NULL OR OLD.received_quantity<>0
  OR EXISTS(SELECT 1 FROM purchase_receipts WHERE purchase_order_id=OLD.purchase_order_id AND company_id=OLD.company_id)
  OR EXISTS(SELECT 1 FROM purchase_order_lines WHERE purchase_order_id=OLD.purchase_order_id AND company_id=OLD.company_id AND received_quantity<>0) THEN
   RAISE EXCEPTION 'Only an unapproved draft without any receiving may change its lines' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM purchase_order_versions v WHERE v.purchase_order_id=parent.id AND v.company_id=parent.company_id AND v.revision=parent.revision
  AND EXISTS(SELECT 1 FROM jsonb_array_elements(v.snapshot_json->'lines') j WHERE j->>'id'=OLD.id::text)) THEN
   RAISE EXCEPTION 'A complete immutable original revision is required before changing purchase lines' USING ERRCODE='23514';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_lines_draft_guard BEFORE UPDATE OR DELETE ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION zhixu_purchase_line_draft_guard();
