CREATE TABLE inventory_adjustment_requests (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  document_id integer NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_adjustment_requests_document_company_fk FOREIGN KEY (document_id,company_id) REFERENCES inventory_documents(id,company_id),
  CONSTRAINT inventory_adjustment_requests_key_check CHECK (request_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$'),
  CONSTRAINT inventory_adjustment_requests_hash_check CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT inventory_adjustment_requests_response_check CHECK (jsonb_typeof(response_json)='object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_adjustment_requests_scope_uidx ON inventory_adjustment_requests(company_id,request_id);
CREATE UNIQUE INDEX inventory_adjustment_requests_document_uidx ON inventory_adjustment_requests(document_id);
--> statement-breakpoint
CREATE FUNCTION zhixu_reject_adjustment_request_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Posted adjustment request receipts are immutable';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER inventory_adjustment_requests_immutable BEFORE UPDATE OR DELETE ON inventory_adjustment_requests
FOR EACH ROW EXECUTE FUNCTION zhixu_reject_adjustment_request_mutation();
