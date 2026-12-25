-- One normalized image per source. Orders split from one capture use the same document.
CREATE TABLE capture_images (
  company_id integer NOT NULL,
  document_id text NOT NULL,
  actor_id integer NOT NULL REFERENCES users(id),
  origin text NOT NULL CHECK(origin IN ('intake','ai_assistant')),
  preview_encrypted text NOT NULL CHECK(left(preview_encrypted,3)='v1:'),
  PRIMARY KEY(company_id,document_id),
  CONSTRAINT capture_image_document_fk FOREIGN KEY(document_id,company_id) REFERENCES source_documents(id,company_id) ON DELETE CASCADE
);
