CREATE TABLE crm_mutation_requests (
 id serial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 request_id text NOT NULL,
 request_hash text NOT NULL,
 actor_user_id integer NOT NULL REFERENCES users(id),
 entity_type text NOT NULL,
 entity_id integer NOT NULL,
 revision integer NOT NULL,
 action text NOT NULL,
 response_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT crm_mutation_requests_actor_company_fk FOREIGN KEY (company_id,actor_user_id) REFERENCES company_members(company_id,user_id),
 CONSTRAINT crm_mutation_requests_version_fk FOREIGN KEY (company_id,entity_type,entity_id,revision) REFERENCES crm_record_versions(company_id,entity_type,entity_id,revision),
 CONSTRAINT crm_mutation_requests_request_id_check CHECK (char_length(request_id) BETWEEN 8 AND 120 AND request_id=btrim(request_id)),
 CONSTRAINT crm_mutation_requests_hash_check CHECK (request_hash ~ '^[0-9a-f]{64}$'),
 CONSTRAINT crm_mutation_requests_entity_check CHECK (entity_type IN ('contact','opportunity','activity') AND entity_id>0 AND revision>0),
 CONSTRAINT crm_mutation_requests_action_check CHECK (action IN ('create','update','progress','complete','archive','restore','cancel')),
 CONSTRAINT crm_mutation_requests_response_check CHECK (jsonb_typeof(response_json)='object'
  AND (response_json->>'entity') IS NOT DISTINCT FROM entity_type
  AND (response_json->'record'->>'id') IS NOT DISTINCT FROM entity_id::text
  AND (response_json->'record'->>'revision') IS NOT DISTINCT FROM revision::text)
);
--> statement-breakpoint
CREATE UNIQUE INDEX crm_mutation_requests_company_request_uidx ON crm_mutation_requests(company_id,request_id);
CREATE INDEX crm_mutation_requests_entity_idx ON crm_mutation_requests(company_id,entity_type,entity_id);
--> statement-breakpoint
CREATE TRIGGER crm_mutation_requests_append_only BEFORE UPDATE OR DELETE ON crm_mutation_requests FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER crm_mutation_requests_no_truncate BEFORE TRUNCATE ON crm_mutation_requests FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
