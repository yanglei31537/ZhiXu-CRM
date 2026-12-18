CREATE TABLE company_inbox_configs (
  company_id integer PRIMARY KEY REFERENCES companies(id),
  host text NOT NULL,
  username text NOT NULL,
  password_encrypted text NOT NULL DEFAULT '',
  enabled integer NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 1,
  updated_by_user_id integer NOT NULL,
  uid_validity text NOT NULL DEFAULT '',
  last_uid bigint NOT NULL DEFAULT 0,
  last_sync_at timestamp with time zone,
  sync_token text NOT NULL DEFAULT '',
  sync_until timestamp with time zone,
  last_error text NOT NULL DEFAULT '',
  last_received integer NOT NULL DEFAULT 0,
  last_skipped integer NOT NULL DEFAULT 0,
  summary_enabled integer NOT NULL DEFAULT 0,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT company_inbox_configs_member_fk FOREIGN KEY(company_id,updated_by_user_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT company_inbox_configs_flags_check CHECK(enabled IN (0,1) AND summary_enabled IN (0,1)),
  CONSTRAINT company_inbox_configs_state_check CHECK(revision>0 AND last_uid>=0 AND last_received>=0 AND last_skipped>=0)
);
--> statement-breakpoint
CREATE TABLE customer_inbox_messages (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  customer_id integer NOT NULL,
  contact_id integer NOT NULL,
  activity_id integer NOT NULL,
  mailbox_hash text NOT NULL,
  uid_validity text NOT NULL,
  uid bigint NOT NULL,
  message_id_hash text,
  from_email text NOT NULL,
  subject text NOT NULL DEFAULT '',
  body_text text NOT NULL DEFAULT '',
  attachments integer NOT NULL DEFAULT 0,
  truncated integer NOT NULL DEFAULT 0,
  received_at timestamp with time zone NOT NULL,
  read_at timestamp with time zone,
  read_by_user_id integer,
  summary text NOT NULL DEFAULT '',
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT customer_inbox_messages_contact_fk FOREIGN KEY(contact_id,customer_id,company_id) REFERENCES crm_contacts(id,customer_id,company_id),
  CONSTRAINT customer_inbox_messages_activity_fk FOREIGN KEY(activity_id,company_id) REFERENCES crm_activities(id,company_id),
  CONSTRAINT customer_inbox_messages_reader_fk FOREIGN KEY(company_id,read_by_user_id) REFERENCES company_members(company_id,user_id),
  CONSTRAINT customer_inbox_messages_read_check CHECK((read_at IS NULL)=(read_by_user_id IS NULL)),
  CONSTRAINT customer_inbox_messages_identity_check CHECK(uid BETWEEN 1 AND 4294967295 AND char_length(uid_validity) BETWEEN 1 AND 128),
  CONSTRAINT customer_inbox_messages_body_check CHECK(attachments>=0 AND truncated IN (0,1) AND char_length(body_text)<=12000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX customer_inbox_messages_uid_uidx ON customer_inbox_messages(company_id,mailbox_hash,uid_validity,uid);
CREATE UNIQUE INDEX customer_inbox_messages_id_uidx ON customer_inbox_messages(company_id,message_id_hash) WHERE message_id_hash IS NOT NULL;
CREATE UNIQUE INDEX customer_inbox_messages_activity_uidx ON customer_inbox_messages(company_id,activity_id);
CREATE INDEX customer_inbox_messages_time_idx ON customer_inbox_messages(company_id,received_at DESC,id DESC);
CREATE INDEX customer_inbox_messages_unread_idx ON customer_inbox_messages(company_id,contact_id,customer_id) WHERE read_at IS NULL;
CREATE INDEX crm_contacts_active_email_idx ON crm_contacts(company_id,lower(btrim(email))) WHERE status='active' AND email<>'';
