-- A customer can confirm a local alias, but a package factor needs a second user.
CREATE TABLE repeat_customer_rules (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  customer_id integer NOT NULL,
  product_id integer NOT NULL,
  product_revision integer NOT NULL CHECK (product_revision > 0),
  base_unit text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('alias','pack')),
  label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
  factor numeric(12,4),
  state text NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by integer REFERENCES users(id),
  reviewed_at timestamptz,
  FOREIGN KEY (customer_id,company_id) REFERENCES customers(id,company_id),
  FOREIGN KEY (product_id,company_id) REFERENCES products(id,company_id),
  CHECK ((kind='alias' AND factor IS NULL AND state IN ('confirmed','revoked'))
    OR (kind='pack' AND factor IS NOT NULL AND factor>0 AND state IN ('pending','approved','rejected','revoked'))),
  CHECK (state NOT IN ('approved','rejected') OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND reviewed_by<>created_by))
);
--> statement-breakpoint
CREATE UNIQUE INDEX repeat_alias_unique ON repeat_customer_rules(company_id,customer_id,lower(label))
  WHERE kind='alias' AND state='confirmed';
CREATE UNIQUE INDEX repeat_pack_unique ON repeat_customer_rules(company_id,customer_id,product_id,lower(label))
  WHERE kind='pack' AND state IN ('pending','approved');
CREATE INDEX repeat_rules_product ON repeat_customer_rules(company_id,customer_id,product_id,state);
--> statement-breakpoint
CREATE TABLE repeat_requests (
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  request_hash text NOT NULL,
  response_json jsonb NOT NULL,
  quote_key text,
  quotation_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id,request_id),
  FOREIGN KEY (quotation_id,company_id) REFERENCES sales_quotations(id,company_id),
  CHECK ((quotation_id IS NULL)=(quote_key IS NULL))
);
CREATE INDEX repeat_quote_key ON repeat_requests(company_id,quote_key) WHERE quote_key IS NOT NULL;
