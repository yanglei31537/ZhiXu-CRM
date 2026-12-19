CREATE TABLE custom_modules (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  name text NOT NULL,
  definition jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX custom_modules_identity ON custom_modules(id,company_id);
--> statement-breakpoint
CREATE UNIQUE INDEX custom_modules_name ON custom_modules(company_id,lower(name));
--> statement-breakpoint
CREATE TABLE custom_module_records (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  module_id integer NOT NULL,
  revision integer NOT NULL,
  definition jsonb NOT NULL,
  values_json jsonb NOT NULL,
  request_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('record','stat','receivable','payable')),
  business_date date NOT NULL,
  due_date date,
  party_name text NOT NULL DEFAULT '',
  amount numeric(18,4),
  status text NOT NULL,
  created_by_user_id integer NOT NULL REFERENCES users(id),
  approved_by_user_id integer REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT custom_module_records_tenant FOREIGN KEY(module_id,company_id) REFERENCES custom_modules(id,company_id),
  CONSTRAINT custom_module_records_state CHECK (
    (mode IN ('record','stat') AND status IN ('recorded','void') AND (mode='record')=(amount IS NULL))
    OR (mode IN ('receivable','payable') AND status IN ('pending','posted','void') AND party_name<>''
      AND due_date IS NOT NULL AND due_date>=business_date AND amount IS NOT NULL AND amount>0 AND amount=round(amount,2)))
);
--> statement-breakpoint
CREATE UNIQUE INDEX custom_module_records_identity ON custom_module_records(id,company_id);
--> statement-breakpoint
CREATE UNIQUE INDEX custom_module_records_request ON custom_module_records(company_id,module_id,request_id);
--> statement-breakpoint
CREATE INDEX custom_module_records_dates ON custom_module_records(company_id,module_id,business_date DESC,id DESC);
