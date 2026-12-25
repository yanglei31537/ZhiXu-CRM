-- Existing messages have no reply. Keep the original body in its own encrypted row.
ALTER TABLE company_chat_messages
  ADD COLUMN reply_to_id integer,
  ADD CONSTRAINT company_chat_reply_fk FOREIGN KEY (company_id,reply_to_id)
    REFERENCES company_chat_messages(company_id,id),
  ADD CONSTRAINT company_chat_reply_check CHECK (reply_to_id IS NULL OR reply_to_id < id);
