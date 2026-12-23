CREATE TABLE customer_family_grants (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  beneficiary_id TEXT NOT NULL,
  invited_by TEXT NOT NULL REFERENCES users(id),
  proof_digest TEXT NOT NULL UNIQUE CHECK(length(proof_digest)=43),
  may_cancel INTEGER NOT NULL CHECK(may_cancel IN (0,1)),
  may_reschedule INTEGER NOT NULL CHECK(may_reschedule IN (0,1)),
  state TEXT NOT NULL CHECK(state IN ('invited','active','rejected','revoked')),
  expires_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,id,branch_id,actor_id,beneficiary_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,beneficiary_id) REFERENCES crm_customers(business_id,id)
) STRICT;
CREATE INDEX customer_family_by_actor ON customer_family_grants(business_id,branch_id,actor_id,state,expires_at);
CREATE INDEX customer_family_by_branch ON customer_family_grants(business_id,branch_id,changed_at DESC);
CREATE TABLE customer_family_bookings (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  beneficiary_id TEXT NOT NULL,
  PRIMARY KEY(business_id,appointment_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,grant_id,branch_id,actor_id,beneficiary_id)
    REFERENCES customer_family_grants(business_id,id,branch_id,actor_id,beneficiary_id)
) STRICT;
CREATE INDEX customer_family_bookings_by_grant ON customer_family_bookings(business_id,grant_id,appointment_id);

CREATE VIEW dependent_appointment_provenance AS
  SELECT business_id,appointment_id FROM scheduling_dependent_bookings
  UNION ALL SELECT business_id,appointment_id FROM customer_family_bookings;
UPDATE foundation_config SET value='65',version=65 WHERE key='schema_version';
