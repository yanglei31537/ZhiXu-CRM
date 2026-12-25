-- Coordinate server instances without keeping a transaction open during scans.
-- Only liveness metadata is shared, never customer data, prompts, or business counts.
CREATE TABLE growth_worker_leases (
  worker text PRIMARY KEY CHECK (worker IN ('pool','cases','rules')),
  run_id uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz NOT NULL,
  last_finished_at timestamptz,
  last_success_at timestamptz
);
