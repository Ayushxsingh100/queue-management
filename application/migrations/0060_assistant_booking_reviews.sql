CREATE TABLE assistant_booking_reviews (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  session_id TEXT NOT NULL,
  schedule_revision INTEGER NOT NULL,
  service_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=43),
  proof_digest TEXT NOT NULL UNIQUE CHECK(length(proof_digest)=43),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;
CREATE INDEX assistant_booking_reviews_expiry ON assistant_booking_reviews(business_id,actor_id,session_id,expires_at);
UPDATE foundation_config SET value='60',version=60 WHERE key='schema_version';
