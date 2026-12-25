-- The customer, group, order, CRM and ledger keys remain untouched. Each source
-- can have just one live destination. The service locks both ends before linking.
CREATE TABLE customer_merges (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  master_id integer NOT NULL,
  source_id integer NOT NULL,
  source_status text NOT NULL CHECK (source_status IN ('active','needs_update')),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 4 AND 500),
  actor_user_id integer NOT NULL,
  request_id uuid NOT NULL,
  request_hash text NOT NULL,
  -- Only the four explicitly chosen public profile fields can be restored.
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes)='object'),
  impact jsonb NOT NULL CHECK (jsonb_typeof(impact)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz,
  undone_by integer,
  undo_reason text,
  undo_request_id uuid,
  undo_hash text,
  FOREIGN KEY(master_id,company_id) REFERENCES customers(id,company_id),
  FOREIGN KEY(source_id,company_id) REFERENCES customers(id,company_id),
  FOREIGN KEY(company_id,actor_user_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY(company_id,undone_by) REFERENCES company_members(company_id,user_id),
  UNIQUE(company_id,request_id),
  UNIQUE(company_id,undo_request_id),
  CHECK (master_id<>source_id),
  CHECK ((undone_at IS NULL AND undone_by IS NULL AND undo_reason IS NULL AND undo_request_id IS NULL AND undo_hash IS NULL)
      OR (undone_at IS NOT NULL AND undone_by IS NOT NULL AND undo_reason IS NOT NULL AND char_length(btrim(undo_reason)) BETWEEN 4 AND 500
          AND undo_request_id IS NOT NULL AND undo_hash IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX customer_merges_source_idx ON customer_merges(company_id,source_id) WHERE undone_at IS NULL;
CREATE INDEX customer_merges_master_idx ON customer_merges(company_id,master_id,id DESC) WHERE undone_at IS NULL;
CREATE INDEX customer_merges_history_idx ON customer_merges(company_id,id DESC);
