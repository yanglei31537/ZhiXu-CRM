CREATE TABLE crm_pool_rules (
  company_id integer PRIMARY KEY REFERENCES companies(id),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  holding_limit integer NOT NULL CHECK (holding_limit BETWEEN 1 AND 5000),
  daily_limit integer NOT NULL CHECK (daily_limit BETWEEN 1 AND 5000),
  recycle_days integer NOT NULL CHECK (recycle_days BETWEEN 0 AND 365),
  rotation jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(rotation)='array' AND jsonb_array_length(rotation)<=100),
  cursor_index integer NOT NULL DEFAULT 0 CHECK (cursor_index>=0),
  updated_by integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id,updated_by) REFERENCES company_members(company_id,user_id)
);
--> statement-breakpoint
CREATE TABLE crm_pool_entries (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  customer_id integer,
  opportunity_id integer,
  owner_user_id integer,
  previous_owner_id integer,
  claimed_at timestamptz,
  retired_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id,company_id),
  CHECK (num_nonnulls(customer_id,opportunity_id)=1),
  CHECK ((owner_user_id IS NULL)=(claimed_at IS NULL)),
  FOREIGN KEY (customer_id,company_id) REFERENCES customers(id,company_id),
  FOREIGN KEY (opportunity_id,company_id) REFERENCES crm_opportunities(id,company_id),
  FOREIGN KEY (company_id,owner_user_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (company_id,previous_owner_id) REFERENCES company_members(company_id,user_id)
);
CREATE UNIQUE INDEX crm_pool_active_customer_idx ON crm_pool_entries(company_id,customer_id)
  WHERE customer_id IS NOT NULL AND retired_at IS NULL;
CREATE UNIQUE INDEX crm_pool_active_opportunity_idx ON crm_pool_entries(company_id,opportunity_id)
  WHERE opportunity_id IS NOT NULL AND retired_at IS NULL;
CREATE INDEX crm_pool_active_owner_idx ON crm_pool_entries(company_id,owner_user_id,updated_at,id)
  WHERE retired_at IS NULL;
CREATE INDEX crm_pool_completed_activity_idx ON crm_activities(company_id,customer_id,owner_user_id,completed_at DESC)
  WHERE status='active' AND task_status='done';
CREATE TRIGGER crm_pool_entries_no_delete BEFORE DELETE ON crm_pool_entries
  FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE TABLE crm_pool_events (
  id serial PRIMARY KEY,
  company_id integer NOT NULL,
  entry_id integer NOT NULL,
  revision integer NOT NULL,
  action text NOT NULL CHECK (action IN ('add','claim','assign','rotate','release','recover','retire','follow')),
  actor_id integer NOT NULL,
  owner_id integer,
  previous_owner_id integer,
  activity_id integer,
  reason text NOT NULL DEFAULT '' CHECK (char_length(reason)<=200),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(company_id,entry_id,revision),
  FOREIGN KEY (entry_id,company_id) REFERENCES crm_pool_entries(id,company_id),
  FOREIGN KEY (company_id,actor_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (company_id,owner_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (company_id,previous_owner_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (activity_id,company_id) REFERENCES crm_activities(id,company_id)
);
CREATE INDEX crm_pool_grants_idx ON crm_pool_events(company_id,owner_id,created_at)
  WHERE action IN ('claim','assign','rotate');
CREATE TRIGGER crm_pool_events_append_only BEFORE UPDATE OR DELETE ON crm_pool_events
  FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER crm_pool_events_no_truncate BEFORE TRUNCATE ON crm_pool_events
  FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE TABLE crm_pool_requests (
  company_id integer NOT NULL,
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 8 AND 120),
  actor_id integer NOT NULL,
  request_hash text NOT NULL,
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,request_id),
  FOREIGN KEY (company_id,actor_id) REFERENCES company_members(company_id,user_id)
);
CREATE TRIGGER crm_pool_requests_append_only BEFORE UPDATE OR DELETE ON crm_pool_requests
  FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER crm_pool_requests_no_truncate BEFORE TRUNCATE ON crm_pool_requests
  FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE UNIQUE INDEX customer_inbox_identity_company_idx ON customer_inbox_messages(id,company_id);
CREATE TABLE crm_inbox_pending (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  mailbox_hash text NOT NULL,
  uid_validity text NOT NULL CHECK(char_length(uid_validity) BETWEEN 1 AND 128),
  uid bigint NOT NULL CHECK(uid BETWEEN 1 AND 4294967295),
  message_id_hash text,
  from_email text NOT NULL CHECK(char_length(from_email)<=254),
  subject text NOT NULL CHECK(char_length(subject)<=500),
  body_text text NOT NULL CHECK(char_length(body_text)<=12000),
  attachments integer NOT NULL CHECK(attachments>=0),
  truncated integer NOT NULL CHECK(truncated IN (0,1)),
  received_at timestamptz NOT NULL,
  cause text NOT NULL CHECK(cause IN ('unknown','multiple','inactive')),
  decision text NOT NULL DEFAULT 'pending',
  resolved_by integer,
  resolved_at timestamptz,
  message_id integer,
  entry_id integer,
  activity_id integer,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(company_id,mailbox_hash,uid_validity,uid),
  FOREIGN KEY (company_id,resolved_by) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (message_id,company_id) REFERENCES customer_inbox_messages(id,company_id),
  FOREIGN KEY (entry_id,company_id) REFERENCES crm_pool_entries(id,company_id),
  FOREIGN KEY (activity_id,company_id) REFERENCES crm_activities(id,company_id),
  CHECK ((decision='pending')=(resolved_by IS NULL) AND (decision='pending')=(resolved_at IS NULL)),
  CHECK (
    (decision IN ('pending','dismiss') AND num_nonnulls(message_id,entry_id,activity_id)=0) OR
    (decision='lead' AND message_id IS NULL AND entry_id IS NOT NULL AND activity_id IS NOT NULL) OR
    (decision='link' AND message_id IS NOT NULL AND entry_id IS NULL AND activity_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX crm_inbox_pending_message_idx ON crm_inbox_pending(company_id,message_id_hash)
  WHERE message_id_hash IS NOT NULL;
CREATE INDEX crm_inbox_pending_time_idx ON crm_inbox_pending(company_id,decision,received_at DESC,id DESC);
CREATE INDEX crm_inbox_pending_activity_idx ON crm_inbox_pending(company_id,activity_id) WHERE activity_id IS NOT NULL;
