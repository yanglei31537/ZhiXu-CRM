-- No policy row means no credit control. Policy edits append an immutable business version.
CREATE TABLE order_credit_policies (
  company_id integer NOT NULL,
  customer_id integer NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  enabled boolean NOT NULL,
  limit_amount numeric(20,2) CHECK (limit_amount>=0),
  grace_days integer CHECK (grace_days BETWEEN 0 AND 3650),
  PRIMARY KEY (company_id,customer_id),
  FOREIGN KEY (customer_id,company_id) REFERENCES customers(id,company_id),
  CHECK (NOT enabled OR limit_amount IS NOT NULL OR grace_days IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE order_credit_versions (
  company_id integer NOT NULL,
  customer_id integer NOT NULL,
  revision integer NOT NULL,
  enabled boolean NOT NULL,
  limit_amount numeric(20,2),
  grace_days integer,
  actor_id integer NOT NULL REFERENCES users(id),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 2 AND 300),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id,customer_id,revision),
  FOREIGN KEY (company_id,customer_id) REFERENCES order_credit_policies(company_id,customer_id)
);
--> statement-breakpoint
CREATE TABLE order_credit_requests (
  id serial PRIMARY KEY,
  company_id integer NOT NULL,
  customer_id integer NOT NULL,
  policy_revision integer NOT NULL,
  applicant_id integer NOT NULL REFERENCES users(id),
  amount numeric(20,2) NOT NULL CHECK (amount>0),
  channel text NOT NULL CHECK (channel IN ('manual','ai','review','correction','quotation')),
  quotation_id integer,
  quotation_revision integer,
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 2 AND 300),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','revoked','used','expired')),
  reviewer_id integer REFERENCES users(id),
  review_reason text CHECK (char_length(btrim(review_reason)) BETWEEN 2 AND 300),
  reviewed_at timestamptz,
  exposure_cap numeric(38,2),
  overdue_cap numeric(38,2),
  overdue_days_cap integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '24 hours'),
  order_id integer,
  used_at timestamptz,
  FOREIGN KEY (company_id,customer_id,policy_revision) REFERENCES order_credit_versions(company_id,customer_id,revision),
  FOREIGN KEY (quotation_id,company_id) REFERENCES sales_quotations(id,company_id),
  FOREIGN KEY (order_id,company_id) REFERENCES orders(id,company_id),
  CHECK ((channel='quotation')=(quotation_id IS NOT NULL)),
  CHECK ((quotation_id IS NULL)=(quotation_revision IS NULL)),
  CHECK ((status='used')=(order_id IS NOT NULL)),
  CHECK ((order_id IS NULL)=(used_at IS NULL)),
  CHECK (status NOT IN ('approved','used') OR (reviewer_id IS NOT NULL AND reviewed_at IS NOT NULL
    AND review_reason IS NOT NULL AND exposure_cap IS NOT NULL AND overdue_cap IS NOT NULL AND overdue_days_cap IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX order_credit_queue_idx ON order_credit_requests(company_id,status,id DESC);
CREATE INDEX order_credit_match_idx ON order_credit_requests(company_id,customer_id,applicant_id,channel,amount)
  WHERE status IN ('approved','pending');
--> statement-breakpoint
CREATE TABLE order_credit_operations (
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 8 AND 100),
  actor_id integer NOT NULL REFERENCES users(id),
  request_hash text NOT NULL,
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,request_id)
);
