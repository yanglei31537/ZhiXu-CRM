CREATE TABLE order_create_requests (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  order_id integer NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_create_requests_order_company_fk FOREIGN KEY (order_id,company_id) REFERENCES orders(id,company_id),
  CONSTRAINT order_create_requests_key_check CHECK (request_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$'),
  CONSTRAINT order_create_requests_hash_check CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT order_create_requests_response_check CHECK (jsonb_typeof(response_json)='object' AND jsonb_typeof(response_json->'order')='object' AND response_json->'order'->>'id' IS NOT NULL AND response_json->'order'->>'id'=order_id::text)
);
--> statement-breakpoint
CREATE UNIQUE INDEX order_create_requests_scope_uidx ON order_create_requests(company_id,request_id);
CREATE UNIQUE INDEX order_create_requests_order_uidx ON order_create_requests(order_id);
--> statement-breakpoint
CREATE FUNCTION zhixu_reject_order_create_request_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Order creation request receipts are immutable';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER order_create_requests_immutable BEFORE UPDATE OR DELETE ON order_create_requests
FOR EACH ROW EXECUTE FUNCTION zhixu_reject_order_create_request_mutation();
