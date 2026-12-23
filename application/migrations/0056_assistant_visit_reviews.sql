CREATE TABLE assistant_visit_reviews (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('cancel','reschedule')),
  selection_start INTEGER,
  proof_digest TEXT NOT NULL UNIQUE CHECK(length(proof_digest)=43),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  PRIMARY KEY(business_id,appointment_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(actor_id) REFERENCES users(id),
  CHECK((operation='reschedule')=(selection_start IS NOT NULL))
) STRICT;
CREATE INDEX assistant_visit_review_active ON assistant_visit_reviews(business_id,actor_id,session_id,expires_at)
  WHERE consumed_at IS NULL;

UPDATE foundation_config SET value='56',version=56 WHERE key='schema_version';
