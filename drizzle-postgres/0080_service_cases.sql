CREATE UNIQUE INDEX service_case_mail_company_idx ON customer_inbox_messages(id,company_id,customer_id);
--> statement-breakpoint
CREATE TABLE service_cases (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  customer_id integer NOT NULL,
  owner_user_id integer NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
  thread_key text CHECK (length(thread_key)=64),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','working','answered','closed')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  due_at timestamptz NOT NULL,
  escalated_at timestamptz,
  answered_at timestamptz,
  closed_at timestamptz,
  shipment_line_id integer,
  replacement_line_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (customer_id,company_id) REFERENCES customers(id,company_id),
  FOREIGN KEY (company_id,owner_user_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (shipment_line_id,company_id) REFERENCES sales_shipment_lines(id,company_id),
  FOREIGN KEY (replacement_line_id,company_id) REFERENCES sales_shipment_lines(id,company_id),
  CHECK (replacement_line_id IS NULL OR (shipment_line_id IS NOT NULL AND shipment_line_id<>replacement_line_id)),
  CHECK ((status='closed')=(closed_at IS NOT NULL)),
  CHECK ((status IN ('answered','closed'))=(answered_at IS NOT NULL)),
  UNIQUE (id,company_id,customer_id),
  UNIQUE (company_id,thread_key),
  UNIQUE (company_id,replacement_line_id)
);
CREATE INDEX service_cases_queue_idx ON service_cases(company_id,owner_user_id,updated_at DESC,id DESC);
CREATE INDEX service_cases_customer_idx ON service_cases(company_id,customer_id);
CREATE INDEX service_cases_deadline_idx ON service_cases(due_at,id) WHERE status IN ('open','working') AND escalated_at IS NULL;
--> statement-breakpoint
-- A single immutable event doubles as a mutation receipt and one verified inbound message link.
CREATE TABLE service_case_events (
  id serial PRIMARY KEY,
  company_id integer NOT NULL,
  customer_id integer NOT NULL,
  case_id integer NOT NULL,
  revision integer NOT NULL,
  actor_user_id integer,
  request_id text,
  request_hash text,
  message_id integer,
  action text NOT NULL CHECK (action IN ('create','attach','follow','answer','close','reopen','assign','shipping','escalate')),
  note text NOT NULL DEFAULT '' CHECK (char_length(note)<=1000),
  status text NOT NULL CHECK (status IN ('open','working','answered','closed')),
  owner_user_id integer NOT NULL,
  due_at timestamptz NOT NULL,
  shipment_line_id integer,
  replacement_line_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (case_id,company_id,customer_id) REFERENCES service_cases(id,company_id,customer_id),
  FOREIGN KEY (message_id,company_id,customer_id) REFERENCES customer_inbox_messages(id,company_id,customer_id),
  FOREIGN KEY (company_id,actor_user_id) REFERENCES company_members(company_id,user_id),
  FOREIGN KEY (company_id,owner_user_id) REFERENCES company_members(company_id,user_id),
  CHECK ((action='escalate' AND actor_user_id IS NULL AND request_id IS NULL AND request_hash IS NULL)
      OR (action<>'escalate' AND actor_user_id IS NOT NULL AND request_id IS NOT NULL AND request_hash IS NOT NULL)),
  CHECK (action<>'attach' OR message_id IS NOT NULL),
  UNIQUE (company_id,message_id),
  UNIQUE (company_id,request_id),
  UNIQUE (company_id,case_id,revision)
);
CREATE TRIGGER service_case_events_immutable BEFORE UPDATE OR DELETE ON service_case_events
  FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER service_case_events_keep BEFORE TRUNCATE ON service_case_events
  FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
