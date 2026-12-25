CREATE TABLE migration_source_templates (
  company_id integer NOT NULL REFERENCES companies(id),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 100),
  export_version text NOT NULL CHECK (length(export_version) BETWEEN 1 AND 60),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  config jsonb NOT NULL CHECK (jsonb_typeof(config)='object'),
  confirmed_by integer NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, provider, export_version)
);
--> statement-breakpoint
CREATE TABLE migration_repeat_jobs (
  id text PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 100),
  export_version text NOT NULL CHECK (length(export_version) BETWEEN 1 AND 60),
  source_hash text NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest)='object'),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  template_revision integer NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  state text NOT NULL CHECK (state IN ('mapping','validating','blocked','review','approved','complete','cancelled')),
  phase text NOT NULL DEFAULT '',
  approved_by integer REFERENCES users(id),
  reason text NOT NULL DEFAULT '',
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id,company_id)
);
CREATE UNIQUE INDEX migration_repeat_upload_uidx ON migration_repeat_jobs(company_id,provider,export_version,source_hash) WHERE state <> 'cancelled';
CREATE INDEX migration_repeat_activity_idx ON migration_repeat_jobs(company_id,updated_at DESC);
--> statement-breakpoint
CREATE TABLE migration_repeat_batches (
  company_id integer NOT NULL,
  job_id text NOT NULL,
  sequence integer NOT NULL CHECK(sequence>0),
  phase text NOT NULL CHECK(phase IN ('customer_group','customer','product','orders')),
  row_count integer NOT NULL CHECK(row_count BETWEEN 1 AND 5000),
  payload_encrypted text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','ready','blocked','committed')),
  report jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(report)='object'),
  project_id text,
  approved_by integer REFERENCES users(id),
  reason text NOT NULL DEFAULT '',
  committed_at timestamptz,
  PRIMARY KEY(company_id,job_id,sequence),
  FOREIGN KEY(job_id,company_id) REFERENCES migration_repeat_jobs(id,company_id),
  FOREIGN KEY(project_id,company_id) REFERENCES migration_projects(id,company_id),
  CHECK((state='committed')=(project_id IS NOT NULL AND committed_at IS NOT NULL AND approved_by IS NOT NULL))
);
