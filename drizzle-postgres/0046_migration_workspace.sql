CREATE TABLE migration_workspace_requests (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 project_id text NOT NULL,
 request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 8 AND 100),
 request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
 response_json jsonb NOT NULL CHECK (jsonb_typeof(response_json) = 'object'),
 created_by_user_id integer NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (company_id,request_id),
 FOREIGN KEY (project_id,company_id) REFERENCES migration_projects(id,company_id)
);
--> statement-breakpoint
CREATE TABLE migration_record_versions (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 project_id text NOT NULL,
 record_id integer NOT NULL,
 revision integer NOT NULL CHECK (revision > 0),
 snapshot_encrypted text NOT NULL,
 reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 2 AND 500),
 created_by_user_id integer NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (company_id,record_id,revision),
 FOREIGN KEY (record_id,project_id,company_id) REFERENCES migration_records(id,project_id,company_id)
);
--> statement-breakpoint
CREATE TABLE migration_entity_links (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 source_provider text NOT NULL CHECK (char_length(btrim(source_provider)) BETWEEN 1 AND 150),
 entity_type text NOT NULL CHECK (entity_type IN ('company_department','employee','product_category','product_brand','supplier','product','warehouse','customer_group','customer','customer_org_unit')),
 external_key text NOT NULL CHECK (char_length(btrim(external_key)) BETWEEN 1 AND 200),
 local_entity_id integer NOT NULL CHECK (local_entity_id > 0),
 record_id integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (record_id,company_id) REFERENCES migration_records(id,company_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX migration_entity_links_source_key_uidx ON migration_entity_links(company_id,lower(btrim(source_provider)),entity_type,upper(btrim(external_key)));
CREATE INDEX migration_entity_links_local_idx ON migration_entity_links(company_id,entity_type,local_entity_id);
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_migration_trace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Migration trace records are immutable' USING ERRCODE='23514'; END;
$$;
--> statement-breakpoint
CREATE TRIGGER migration_workspace_requests_immutable BEFORE UPDATE OR DELETE ON migration_workspace_requests FOR EACH ROW EXECUTE FUNCTION zhixu_guard_migration_trace();
CREATE TRIGGER migration_record_versions_immutable BEFORE UPDATE OR DELETE ON migration_record_versions FOR EACH ROW EXECUTE FUNCTION zhixu_guard_migration_trace();
CREATE TRIGGER migration_entity_links_immutable BEFORE UPDATE OR DELETE ON migration_entity_links FOR EACH ROW EXECUTE FUNCTION zhixu_guard_migration_trace();
