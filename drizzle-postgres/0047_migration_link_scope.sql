CREATE FUNCTION zhixu_check_migration_link_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_table text; valid boolean;
BEGIN
 target_table := CASE NEW.entity_type WHEN 'company_department' THEN 'company_departments' WHEN 'employee' THEN 'employees'
  WHEN 'product_category' THEN 'product_categories' WHEN 'product_brand' THEN 'product_brands' WHEN 'supplier' THEN 'suppliers'
  WHEN 'product' THEN 'products' WHEN 'warehouse' THEN 'warehouses' WHEN 'customer_group' THEN 'customer_groups'
  WHEN 'customer' THEN 'customers' WHEN 'customer_org_unit' THEN 'customer_org_units' END;
 IF target_table IS NULL THEN RAISE EXCEPTION 'Unsupported migration target' USING ERRCODE='23514'; END IF;
 EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE company_id=$1 AND id=$2)', target_table) INTO valid USING NEW.company_id,NEW.local_entity_id;
 IF NOT valid THEN RAISE EXCEPTION 'Migration target must belong to the source company' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER migration_entity_links_scope BEFORE INSERT ON migration_entity_links FOR EACH ROW EXECUTE FUNCTION zhixu_check_migration_link_scope();
