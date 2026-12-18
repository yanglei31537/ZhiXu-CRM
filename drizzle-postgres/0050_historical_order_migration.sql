CREATE TABLE migration_order_groups (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 project_id text NOT NULL,
 source_provider text NOT NULL CHECK(char_length(btrim(source_provider)) BETWEEN 1 AND 150),
 external_order_key text NOT NULL CHECK(char_length(btrim(external_order_key)) BETWEEN 1 AND 200),
 group_fingerprint text NOT NULL CHECK(group_fingerprint ~ '^[0-9a-f]{64}$'),
 source_order_number text NOT NULL,
 business_date date NOT NULL CHECK(business_date >= DATE '1900-01-01'),
 currency text NOT NULL CHECK(currency='CNY'),
 price_basis text NOT NULL CHECK(price_basis='tax_inclusive'),
 line_count integer NOT NULL CHECK(line_count>0 AND line_count<=5000),
 header_count integer NOT NULL CHECK(header_count BETWEEN 0 AND 1),
 output_count integer NOT NULL CHECK(output_count>0 AND output_count<=5000),
 amount_excluding_tax numeric(18,2) NOT NULL CHECK(amount_excluding_tax>=0),
 tax_amount numeric(18,2) NOT NULL CHECK(tax_amount>=0),
 amount_including_tax numeric(18,2) NOT NULL CHECK(amount_including_tax>=0 AND amount_including_tax=amount_excluding_tax+tax_amount),
 source_snapshot_encrypted text NOT NULL,
 reason text NOT NULL CHECK(char_length(btrim(reason)) BETWEEN 4 AND 500),
 created_by_user_id integer NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(project_id,company_id) REFERENCES migration_projects(id,company_id)
);
CREATE UNIQUE INDEX migration_order_groups_identity_company_uidx ON migration_order_groups(id,company_id);
CREATE UNIQUE INDEX migration_order_groups_identity_project_company_uidx ON migration_order_groups(id,project_id,company_id);
CREATE UNIQUE INDEX migration_order_groups_origin_uidx ON migration_order_groups(company_id,lower(btrim(source_provider)),btrim(external_order_key));
CREATE INDEX migration_order_groups_project_idx ON migration_order_groups(company_id,project_id,id);
--> statement-breakpoint
CREATE TABLE migration_order_outputs (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 group_id integer NOT NULL,
 order_id integer NOT NULL,
 partition_key text NOT NULL,
 source_snapshot_encrypted text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(group_id,company_id) REFERENCES migration_order_groups(id,company_id),
 FOREIGN KEY(order_id,company_id) REFERENCES orders(id,company_id),
 UNIQUE(company_id,order_id),
 UNIQUE(group_id,company_id,partition_key),
 UNIQUE(group_id,company_id,order_id)
);
--> statement-breakpoint
CREATE TABLE migration_order_sources (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 group_id integer NOT NULL,
 project_id text NOT NULL,
 record_id integer NOT NULL,
 record_revision integer NOT NULL CHECK(record_revision>0),
 source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'),
 entity_type text NOT NULL CHECK(entity_type IN ('order','order_item')),
 external_line_key text,
 order_id integer,
 order_item_id integer,
 source_document_id text NOT NULL,
 file_id text NOT NULL,
 source_sheet text NOT NULL,
 source_row_number integer NOT NULL CHECK(source_row_number>0),
 source_snapshot_encrypted text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(company_id,record_id),
 UNIQUE(company_id,order_item_id),
 FOREIGN KEY(group_id,project_id,company_id) REFERENCES migration_order_groups(id,project_id,company_id),
 FOREIGN KEY(record_id,project_id,company_id) REFERENCES migration_records(id,project_id,company_id),
 FOREIGN KEY(file_id,project_id,company_id) REFERENCES migration_files(id,project_id,company_id),
 FOREIGN KEY(source_document_id,company_id) REFERENCES source_documents(id,company_id),
 FOREIGN KEY(group_id,company_id,order_id) REFERENCES migration_order_outputs(group_id,company_id,order_id),
 FOREIGN KEY(order_item_id,order_id,company_id) REFERENCES order_items(id,order_id,company_id),
 CHECK((entity_type='order' AND external_line_key IS NULL AND order_id IS NULL AND order_item_id IS NULL)
  OR (entity_type='order_item' AND external_line_key IS NOT NULL AND char_length(btrim(external_line_key)) BETWEEN 1 AND 200 AND order_id IS NOT NULL AND order_item_id IS NOT NULL))
);
CREATE UNIQUE INDEX migration_order_sources_line_uidx ON migration_order_sources(group_id,external_line_key) WHERE entity_type='order_item';
CREATE INDEX migration_order_sources_output_idx ON migration_order_sources(company_id,order_id,order_item_id);
--> statement-breakpoint
ALTER TABLE migration_results DROP CONSTRAINT migration_results_entity_type_check;
ALTER TABLE migration_results ADD CONSTRAINT migration_results_entity_type_check CHECK(local_entity_type IN ('company_department','employee','product_category','product_brand','supplier','product','warehouse','inventory_document','inventory_movement','customer_group','customer','customer_org_unit','order','order_item','historical_order_group'));
--> statement-breakpoint
CREATE FUNCTION zhixu_validate_historical_migration_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='migration_order_outputs' THEN
  IF NOT EXISTS(SELECT 1 FROM orders o JOIN migration_order_groups g ON g.id=NEW.group_id AND g.company_id=o.company_id
   WHERE o.id=NEW.order_id AND o.company_id=NEW.company_id AND o.migration_mode='archive_only' AND o.order_date=g.business_date) THEN
   RAISE EXCEPTION 'Historical migration output must be an archived order in the original period' USING ERRCODE='23514';
  END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM migration_records r JOIN migration_files f ON f.id=r.file_id AND f.company_id=r.company_id
   WHERE r.id=NEW.record_id AND r.company_id=NEW.company_id AND r.project_id=NEW.project_id AND r.file_id=NEW.file_id
    AND r.source_sheet=NEW.source_sheet AND r.source_row_number=NEW.source_row_number AND r.entity_type=NEW.entity_type
    AND r.revision=NEW.record_revision AND f.source_document_id=NEW.source_document_id) THEN
   RAISE EXCEPTION 'Historical migration source coordinates or revision do not match' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER migration_order_output_scope BEFORE INSERT ON migration_order_outputs FOR EACH ROW EXECUTE FUNCTION zhixu_validate_historical_migration_source();
CREATE TRIGGER migration_order_source_scope BEFORE INSERT ON migration_order_sources FOR EACH ROW EXECUTE FUNCTION zhixu_validate_historical_migration_source();
--> statement-breakpoint
CREATE FUNCTION zhixu_validate_historical_migration_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gid integer; cid integer; g migration_order_groups%ROWTYPE; n integer; headers integer; outputs integer; net numeric; tax numeric; gross numeric;
BEGIN
 IF TG_TABLE_NAME='migration_order_groups' THEN gid := NEW.id; ELSE gid := NEW.group_id; END IF;
 cid := NEW.company_id;
 SELECT * INTO g FROM migration_order_groups WHERE id=gid AND company_id=cid;
 SELECT count(*) FILTER(WHERE entity_type='order_item'), count(*) FILTER(WHERE entity_type='order') INTO n,headers FROM migration_order_sources WHERE group_id=gid AND company_id=cid;
 SELECT count(*),COALESCE(sum(o.amount_excluding_tax),0),COALESCE(sum(o.tax_amount),0),COALESCE(sum(o.amount_including_tax),0)
 INTO outputs,net,tax,gross FROM migration_order_outputs x JOIN orders o ON o.id=x.order_id AND o.company_id=x.company_id WHERE x.group_id=gid AND x.company_id=cid;
 IF n<>g.line_count OR headers<>g.header_count OR outputs<>g.output_count OR net<>g.amount_excluding_tax OR tax<>g.tax_amount OR gross<>g.amount_including_tax THEN
  RAISE EXCEPTION 'Historical migration must commit a complete group with balanced output totals' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM migration_order_outputs x JOIN orders o ON o.id=x.order_id AND o.company_id=x.company_id WHERE x.group_id=gid AND x.company_id=cid AND
  (o.migration_mode<>'archive_only' OR o.order_date<>g.business_date OR NOT EXISTS(SELECT 1 FROM migration_order_sources s WHERE s.group_id=gid AND s.company_id=cid AND s.order_id=o.id)
   OR o.amount_excluding_tax<>(SELECT COALESCE(sum(i.amount_excluding_tax),0) FROM order_items i WHERE i.order_id=o.id AND i.company_id=cid)
   OR o.tax_amount<>(SELECT COALESCE(sum(i.tax_amount),0) FROM order_items i WHERE i.order_id=o.id AND i.company_id=cid)
   OR o.amount_including_tax<>(SELECT COALESCE(sum(i.amount_including_tax),0) FROM order_items i WHERE i.order_id=o.id AND i.company_id=cid)))
  OR EXISTS(SELECT 1 FROM order_items i JOIN migration_order_outputs x ON x.order_id=i.order_id AND x.company_id=i.company_id WHERE x.group_id=gid AND x.company_id=cid AND NOT EXISTS(SELECT 1 FROM migration_order_sources s WHERE s.group_id=gid AND s.company_id=cid AND s.order_item_id=i.id)) THEN
  RAISE EXCEPTION 'Historical migration lines and output orders must balance and retain source links' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER migration_order_group_complete AFTER INSERT ON migration_order_groups DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_historical_migration_complete();
CREATE CONSTRAINT TRIGGER migration_order_output_complete AFTER INSERT ON migration_order_outputs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_historical_migration_complete();
CREATE CONSTRAINT TRIGGER migration_order_source_complete AFTER INSERT ON migration_order_sources DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_historical_migration_complete();
--> statement-breakpoint
CREATE TRIGGER migration_order_groups_immutable BEFORE UPDATE OR DELETE ON migration_order_groups FOR EACH ROW EXECUTE FUNCTION zhixu_guard_migration_trace();
CREATE TRIGGER migration_order_outputs_immutable BEFORE UPDATE OR DELETE ON migration_order_outputs FOR EACH ROW EXECUTE FUNCTION zhixu_guard_migration_trace();
CREATE TRIGGER migration_order_sources_immutable BEFORE UPDATE OR DELETE ON migration_order_sources FOR EACH ROW EXECUTE FUNCTION zhixu_guard_migration_trace();
CREATE TRIGGER migration_order_groups_no_truncate BEFORE TRUNCATE ON migration_order_groups FOR EACH STATEMENT EXECUTE FUNCTION zhixu_guard_migration_trace();
CREATE TRIGGER migration_order_outputs_no_truncate BEFORE TRUNCATE ON migration_order_outputs FOR EACH STATEMENT EXECUTE FUNCTION zhixu_guard_migration_trace();
CREATE TRIGGER migration_order_sources_no_truncate BEFORE TRUNCATE ON migration_order_sources FOR EACH STATEMENT EXECUTE FUNCTION zhixu_guard_migration_trace();
