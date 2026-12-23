CREATE TABLE branch_review_destinations (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  destination TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
CREATE TABLE branch_review_destination_history (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  destination TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  audit_id TEXT NOT NULL UNIQUE REFERENCES security_events(id),
  PRIMARY KEY(business_id,branch_id,revision),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE INDEX assistant_booking_retention ON assistant_booking_reviews(business_id,branch_id,expires_at);
CREATE INDEX assistant_reception_retention ON assistant_reception_requests(business_id,branch_id,expires_at);
CREATE INDEX visit_document_intent_expiry ON visit_document_intents(business_id,expires_at,appointment_id);
UPDATE foundation_config SET value='63',version=63 WHERE key='schema_version';
