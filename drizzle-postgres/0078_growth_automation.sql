-- A trigger can have only one active configuration per company. Saving a
-- revision or pausing and resuming it never resets the action receipts.
CREATE TABLE growth_automation_rules (
  company_id integer NOT NULL REFERENCES companies(id),
  kind text NOT NULL CHECK (kind IN ('quote_expiring','quote_silent','converted_open','followup_late','task_late',
      'bill_late','order_waiting','stock_short','customer_idle','mail_unread')),
  threshold_days integer NOT NULL CHECK (threshold_days BETWEEN 0 AND 3650),
  due_days integer NOT NULL CHECK (due_days BETWEEN 0 AND 90),
  assignment text NOT NULL CHECK (assignment IN ('source','fixed')),
  assignee_id integer NOT NULL,
  action text NOT NULL CHECK (action IN ('task','escalate')),
  supervisor_id integer,
  escalation_days integer NOT NULL CHECK (escalation_days BETWEEN 1 AND 90),
  creator_id integer NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_run timestamptz,
  PRIMARY KEY (company_id,kind),
  CHECK ((action = 'escalate') = (supervisor_id IS NOT NULL)),
  CHECK (supervisor_id IS DISTINCT FROM assignee_id),
  FOREIGN KEY (company_id,creator_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (company_id,assignee_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (company_id,supervisor_id) REFERENCES company_members(company_id,user_id)
);
CREATE INDEX growth_automation_schedule_idx ON growth_automation_rules(last_run NULLS FIRST,company_id,kind) WHERE enabled;
--> statement-breakpoint
CREATE TABLE growth_automation_tasks (
  company_id integer NOT NULL REFERENCES companies(id),
  kind text NOT NULL,
  source_id integer NOT NULL CHECK (source_id > 0),
  anchor_date date NOT NULL,
  escalation boolean NOT NULL,
  activity_id integer NOT NULL,
  creator_id integer NOT NULL,
  rule_revision integer NOT NULL CHECK (rule_revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id,kind,source_id,anchor_date,escalation),
  UNIQUE (company_id,activity_id),
  FOREIGN KEY (company_id,creator_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (activity_id,company_id) REFERENCES crm_activities(id,company_id)
);
CREATE TRIGGER growth_automation_tasks_immutable BEFORE UPDATE OR DELETE ON growth_automation_tasks
  FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER growth_automation_tasks_no_truncate BEFORE TRUNCATE ON growth_automation_tasks
  FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE TABLE growth_automation_runs (
  id bigserial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  kind text NOT NULL,
  creator_id integer NOT NULL,
  revision integer NOT NULL,
  mode text NOT NULL CHECK (mode IN ('scheduled','manual','preview','claim')),
  created integer NOT NULL DEFAULT 0 CHECK (created >= 0),
  escalated integer NOT NULL DEFAULT 0 CHECK (escalated BETWEEN 0 AND created),
  message text NOT NULL,
  failed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id,creator_id) REFERENCES company_members(company_id,user_id)
);
CREATE INDEX growth_automation_runs_history_idx ON growth_automation_runs(company_id,id DESC);
CREATE TRIGGER growth_automation_runs_immutable BEFORE UPDATE OR DELETE ON growth_automation_runs
  FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER growth_automation_runs_no_truncate BEFORE TRUNCATE ON growth_automation_runs
  FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE INDEX growth_automation_activities_idx ON crm_activities(company_id,customer_id,occurred_date)
  WHERE status='active' AND kind<>'task';
CREATE INDEX growth_automation_quotes_idx ON sales_quotations(company_id,valid_until) WHERE status='approved';
CREATE INDEX growth_automation_bills_idx ON settlement_bills(company_id,due_date)
  WHERE direction='receivable' AND status='open' AND due_date IS NOT NULL;
