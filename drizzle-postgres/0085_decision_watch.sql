-- Opt-in, personal reviews. Never change an order, the ledger or an inventory balance.
CREATE TABLE decision_watches (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  user_id integer NOT NULL REFERENCES users(id),
  quote_id integer NOT NULL,
  revision integer NOT NULL CHECK(revision>0),
  assumptions jsonb NOT NULL,
  initial_summary jsonb NOT NULL,
  latest_summary jsonb NOT NULL,
  stamp text NOT NULL,
  state text NOT NULL CHECK(state IN ('saved','watching','attention','paused','closed')),
  reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  activity_id integer,
  checked_at timestamptz NOT NULL DEFAULT now(),
  next_check timestamptz,
  saved_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(company_id,user_id,quote_id),
  UNIQUE(id,company_id,user_id),
  FOREIGN KEY(quote_id,company_id) REFERENCES sales_quotations(id,company_id),
  FOREIGN KEY(activity_id,company_id) REFERENCES crm_activities(id,company_id),
  CHECK((state IN ('watching','attention'))=(next_check IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX decision_due_idx ON decision_watches(next_check,id) WHERE next_check IS NOT NULL;
--> statement-breakpoint
CREATE TABLE decision_events (
  id bigserial PRIMARY KEY, company_id integer NOT NULL, user_id integer NOT NULL, watch_id integer NOT NULL,
  revision integer NOT NULL, action text NOT NULL, reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  assumptions jsonb, summary jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(watch_id,company_id,user_id) REFERENCES decision_watches(id,company_id,user_id)
);
--> statement-breakpoint
CREATE INDEX decision_history_idx ON decision_events(company_id,user_id,watch_id,id DESC);
--> statement-breakpoint
ALTER TABLE growth_worker_leases DROP CONSTRAINT growth_worker_leases_worker_check;
--> statement-breakpoint
ALTER TABLE growth_worker_leases ADD CONSTRAINT growth_worker_leases_worker_check CHECK (worker IN ('pool','cases','rules','decisions'));
