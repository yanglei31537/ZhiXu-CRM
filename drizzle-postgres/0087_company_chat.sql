CREATE TABLE company_chat_messages (
  id serial PRIMARY KEY,
  company_id integer NOT NULL,
  sender_id integer NOT NULL,
  recipient_id integer NOT NULL,
  client_id text NOT NULL,
  body_encrypted text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at timestamptz,
  CONSTRAINT company_chat_sender_fk FOREIGN KEY (company_id,sender_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT company_chat_recipient_fk FOREIGN KEY (company_id,recipient_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT company_chat_peer_check CHECK (sender_id <> recipient_id),
  CONSTRAINT company_chat_client_check CHECK (client_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$'),
  CONSTRAINT company_chat_body_check CHECK (left(body_encrypted,3)='v1:')
);
--> statement-breakpoint
CREATE UNIQUE INDEX company_chat_client_uidx ON company_chat_messages(company_id,sender_id,client_id);
--> statement-breakpoint
CREATE UNIQUE INDEX company_chat_identity_uidx ON company_chat_messages(company_id,id);
--> statement-breakpoint
CREATE INDEX company_chat_pair_idx ON company_chat_messages(company_id,sender_id,recipient_id,id DESC);
--> statement-breakpoint
CREATE INDEX company_chat_unread_idx ON company_chat_messages(company_id,recipient_id,sender_id,id) WHERE read_at IS NULL;
