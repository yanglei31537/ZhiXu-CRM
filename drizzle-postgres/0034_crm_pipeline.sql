CREATE TABLE crm_contacts (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  customer_id integer NOT NULL,
  owner_user_id integer NOT NULL,
  name text NOT NULL,
  job_title text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active',
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_contacts_customer_company_fk FOREIGN KEY (customer_id,company_id) REFERENCES customers(id,company_id),
  CONSTRAINT crm_contacts_owner_company_fk FOREIGN KEY (company_id,owner_user_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT crm_contacts_status_check CHECK (status IN ('active','archived')),
  CONSTRAINT crm_contacts_revision_check CHECK (revision>0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX crm_contacts_identity_company_uidx ON crm_contacts(id,company_id);
CREATE UNIQUE INDEX crm_contacts_customer_identity_uidx ON crm_contacts(id,customer_id,company_id);
CREATE INDEX crm_contacts_customer_status_idx ON crm_contacts(company_id,customer_id,status);
--> statement-breakpoint
CREATE TABLE crm_opportunities (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  customer_id integer,
  contact_id integer,
  owner_user_id integer NOT NULL,
  title text NOT NULL,
  prospect_name text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT '',
  expected_amount numeric(20,2) NOT NULL DEFAULT 0,
  expected_close_date date,
  next_follow_up_date date,
  stage text NOT NULL DEFAULT 'new',
  stage_reason text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  closed_at timestamptz,
  status text NOT NULL DEFAULT 'active',
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_opportunities_customer_company_fk FOREIGN KEY (customer_id,company_id) REFERENCES customers(id,company_id),
  CONSTRAINT crm_opportunities_contact_customer_fk FOREIGN KEY (contact_id,customer_id,company_id) REFERENCES crm_contacts(id,customer_id,company_id),
  CONSTRAINT crm_opportunities_owner_company_fk FOREIGN KEY (company_id,owner_user_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT crm_opportunities_stage_check CHECK (stage IN ('new','contacted','qualified','proposal','won','lost')),
  CONSTRAINT crm_opportunities_status_check CHECK (status IN ('active','archived')),
  CONSTRAINT crm_opportunities_revision_check CHECK (revision>0),
  CONSTRAINT crm_opportunities_amount_check CHECK (expected_amount>=0),
  CONSTRAINT crm_opportunities_contact_check CHECK (contact_id IS NULL OR customer_id IS NOT NULL),
  CONSTRAINT crm_opportunities_prospect_check CHECK (customer_id IS NOT NULL OR length(btrim(prospect_name))>0),
  CONSTRAINT crm_opportunities_closed_check CHECK ((stage IN ('won','lost'))=(closed_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX crm_opportunities_identity_company_uidx ON crm_opportunities(id,company_id);
CREATE INDEX crm_opportunities_pipeline_idx ON crm_opportunities(company_id,status,stage,owner_user_id);
CREATE INDEX crm_opportunities_follow_up_idx ON crm_opportunities(company_id,next_follow_up_date) WHERE status='active' AND stage NOT IN ('won','lost');
--> statement-breakpoint
CREATE TABLE crm_activities (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  customer_id integer,
  contact_id integer,
  opportunity_id integer,
  owner_user_id integer NOT NULL,
  kind text NOT NULL,
  subject text NOT NULL,
  content text NOT NULL DEFAULT '',
  occurred_date date NOT NULL,
  due_date date,
  task_status text NOT NULL DEFAULT 'done',
  completion_note text NOT NULL DEFAULT '',
  completed_at timestamptz,
  status text NOT NULL DEFAULT 'active',
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_activities_customer_company_fk FOREIGN KEY (customer_id,company_id) REFERENCES customers(id,company_id),
  CONSTRAINT crm_activities_contact_customer_fk FOREIGN KEY (contact_id,customer_id,company_id) REFERENCES crm_contacts(id,customer_id,company_id),
  CONSTRAINT crm_activities_opportunity_company_fk FOREIGN KEY (opportunity_id,company_id) REFERENCES crm_opportunities(id,company_id),
  CONSTRAINT crm_activities_owner_company_fk FOREIGN KEY (company_id,owner_user_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT crm_activities_kind_check CHECK (kind IN ('call','email','meeting','note','task')),
  CONSTRAINT crm_activities_task_status_check CHECK (task_status IN ('open','done','cancelled')),
  CONSTRAINT crm_activities_status_check CHECK (status IN ('active','archived')),
  CONSTRAINT crm_activities_revision_check CHECK (revision>0),
  CONSTRAINT crm_activities_link_check CHECK (customer_id IS NOT NULL OR opportunity_id IS NOT NULL),
  CONSTRAINT crm_activities_contact_check CHECK (contact_id IS NULL OR customer_id IS NOT NULL),
  CONSTRAINT crm_activities_task_date_check CHECK (kind<>'task' OR due_date IS NOT NULL),
  CONSTRAINT crm_activities_log_check CHECK (kind='task' OR task_status='done'),
  CONSTRAINT crm_activities_completion_check CHECK ((task_status='done')=(completed_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX crm_activities_identity_company_uidx ON crm_activities(id,company_id);
CREATE INDEX crm_activities_opportunity_idx ON crm_activities(company_id,opportunity_id,occurred_date);
CREATE INDEX crm_activities_due_idx ON crm_activities(company_id,owner_user_id,due_date) WHERE kind='task' AND task_status='open' AND status='active';
--> statement-breakpoint
CREATE TABLE crm_record_versions (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  entity_type text NOT NULL,
  entity_id integer NOT NULL,
  revision integer NOT NULL,
  action text NOT NULL,
  reason text NOT NULL,
  snapshot_json jsonb NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_record_versions_entity_check CHECK (entity_type IN ('contact','opportunity','activity')),
  CONSTRAINT crm_record_versions_revision_check CHECK (revision>0),
  CONSTRAINT crm_record_versions_json_check CHECK (jsonb_typeof(snapshot_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX crm_record_versions_entity_revision_uidx ON crm_record_versions(company_id,entity_type,entity_id,revision);
CREATE TRIGGER crm_record_versions_append_only BEFORE UPDATE OR DELETE ON crm_record_versions FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER crm_record_versions_no_truncate BEFORE TRUNCATE ON crm_record_versions FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER crm_contacts_no_delete BEFORE DELETE ON crm_contacts FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER crm_opportunities_no_delete BEFORE DELETE ON crm_opportunities FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER crm_activities_no_delete BEFORE DELETE ON crm_activities FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
