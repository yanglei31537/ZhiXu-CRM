-- Part 0 holds the note. Each separate picture can be accessed without loading the other originals.
CREATE TABLE order_evidence (
  company_id integer NOT NULL,
  order_id integer NOT NULL,
  part integer NOT NULL,
  body_encrypted text NOT NULL,
  PRIMARY KEY(company_id,order_id,part),
  CONSTRAINT order_evidence_parent_fk FOREIGN KEY(order_id,company_id) REFERENCES orders(id,company_id) ON DELETE CASCADE,
  CONSTRAINT order_evidence_part_check CHECK(part BETWEEN 0 AND 4),
  CONSTRAINT order_evidence_body_check CHECK(left(body_encrypted,3)='v1:')
);
