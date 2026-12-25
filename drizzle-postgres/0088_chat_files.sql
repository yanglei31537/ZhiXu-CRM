-- Downloadable original and the mutable collaboration snapshot have separate lifetimes.
CREATE TABLE company_chat_files (
  company_id integer NOT NULL,
  message_id integer NOT NULL,
  metadata_encrypted text NOT NULL,
  original_encrypted text NOT NULL,
  state_encrypted text,
  revision integer NOT NULL DEFAULT 1,
  editor_id integer NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,message_id),
  CONSTRAINT chat_file_message_fk FOREIGN KEY(company_id,message_id) REFERENCES company_chat_messages(company_id,id) ON DELETE CASCADE,
  CONSTRAINT chat_file_body_check CHECK(revision > 0 AND left(metadata_encrypted,3)='v1:' AND left(original_encrypted,3)='v1:' AND (state_encrypted IS NULL OR left(state_encrypted,3)='v1:'))
);
