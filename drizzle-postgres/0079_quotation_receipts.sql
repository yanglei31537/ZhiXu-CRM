-- Links and replies form an append-only history, tied to a saved quotation revision.
CREATE TABLE quotation_receipt_events (
  id serial PRIMARY KEY,
  company_id integer NOT NULL,
  quotation_id integer NOT NULL,
  revision integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('issue', 'revoke', 'online', 'offline')),
  actor_user_id integer REFERENCES users(id),
  actor_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_on date,
  token_hash text UNIQUE,
  link_id integer,
  decision text CHECK (decision IN ('accept', 'decline', 'revise')),
  respondent text NOT NULL DEFAULT '' CHECK (length(respondent) <= 80),
  memo text NOT NULL DEFAULT '' CHECK (length(memo) <= 500),
  snapshot_json jsonb,
  CONSTRAINT quotation_receipt_snapshot_scope_fk FOREIGN KEY (company_id, quotation_id, revision)
    REFERENCES sales_quotation_versions(company_id, quotation_id, revision),
  UNIQUE (company_id, quotation_id, revision, id),
  FOREIGN KEY (company_id, quotation_id, revision, link_id)
    REFERENCES quotation_receipt_events(company_id, quotation_id, revision, id),
  CHECK ((kind = 'online') = (actor_user_id IS NULL)),
  CHECK ((kind = 'issue') = (expires_on IS NOT NULL)),
  CHECK ((kind = 'issue') = (token_hash IS NOT NULL) AND (token_hash IS NULL OR token_hash ~ '^[a-f0-9]{64}$')),
  CHECK ((kind IN ('online', 'revoke')) = (link_id IS NOT NULL)),
  CHECK ((kind IN ('online', 'offline')) = (decision IS NOT NULL)),
  CHECK ((decision IS NOT NULL) = (length(respondent) > 0)),
  CHECK ((kind <> 'revoke') = (snapshot_json IS NOT NULL) AND jsonb_typeof(snapshot_json) = 'object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX quotation_receipt_one_response ON quotation_receipt_events(company_id, quotation_id, revision) WHERE kind IN ('online', 'offline');
CREATE UNIQUE INDEX quotation_receipt_close_once ON quotation_receipt_events(link_id) WHERE link_id IS NOT NULL;
CREATE INDEX quotation_receipt_history ON quotation_receipt_events(company_id, quotation_id, id DESC);
--> statement-breakpoint
CREATE TRIGGER quotation_receipt_events_immutable BEFORE UPDATE OR DELETE ON quotation_receipt_events
  FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER quotation_receipt_events_no_truncate BEFORE TRUNCATE ON quotation_receipt_events
  FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
