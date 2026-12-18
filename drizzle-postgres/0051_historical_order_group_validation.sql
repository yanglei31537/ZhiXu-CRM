-- Each original group is inserted atomically; its members cannot be appended by a later transaction.
-- Existing groups receive this migration's transaction ID, which ceases to be current on commit.
ALTER TABLE migration_order_groups ADD COLUMN creation_transaction_id bigint NOT NULL DEFAULT txid_current();
CREATE INDEX migration_order_sources_group_entity_idx ON migration_order_sources(group_id,company_id,entity_type);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION zhixu_validate_historical_migration_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE g migration_order_groups%ROWTYPE; present_count integer;
BEGIN
 SELECT * INTO g FROM migration_order_groups WHERE id=NEW.group_id AND company_id=NEW.company_id;
 IF NOT FOUND OR g.creation_transaction_id<>txid_current() THEN
  RAISE EXCEPTION 'Historical group members must be created in the original transaction' USING ERRCODE='23514';
 END IF;
 IF TG_TABLE_NAME='migration_order_outputs' THEN
  SELECT count(*) INTO present_count FROM migration_order_outputs WHERE group_id=NEW.group_id AND company_id=NEW.company_id;
  IF present_count>=g.output_count THEN
   RAISE EXCEPTION 'Historical output count exceeds declared complete group' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM orders o WHERE o.id=NEW.order_id AND o.company_id=NEW.company_id AND o.migration_mode='archive_only' AND o.order_date=g.business_date) THEN
   RAISE EXCEPTION 'Historical migration output must be an archived order in the original period' USING ERRCODE='23514';
  END IF;
 ELSE
  SELECT count(*) INTO present_count FROM migration_order_sources WHERE group_id=NEW.group_id AND company_id=NEW.company_id AND entity_type=NEW.entity_type;
  IF (NEW.entity_type='order' AND present_count>=g.header_count) OR (NEW.entity_type='order_item' AND present_count>=g.line_count) THEN
   RAISE EXCEPTION 'Historical source count exceeds declared complete group' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM migration_records r JOIN migration_files f ON f.id=r.file_id AND f.company_id=r.company_id
   WHERE r.id=NEW.record_id AND r.company_id=NEW.company_id AND r.project_id=NEW.project_id AND r.file_id=NEW.file_id
    AND r.source_sheet=NEW.source_sheet AND r.source_row_number=NEW.source_row_number AND r.entity_type=NEW.entity_type
    AND r.revision=NEW.record_revision AND f.source_document_id=NEW.source_document_id) THEN
   RAISE EXCEPTION 'Historical migration source coordinates or revision do not match' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- The group event sees all member writes at transaction end. Per-row upper bounds
-- above remain active even after SET CONSTRAINTS IMMEDIATE then DEFERRED, so an
-- already-validated group cannot acquire extra members later in the same transaction.
DROP TRIGGER migration_order_output_complete ON migration_order_outputs;
DROP TRIGGER migration_order_source_complete ON migration_order_sources;
