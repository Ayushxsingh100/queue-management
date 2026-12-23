CREATE TABLE assistant_reception_handoffs (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('booking','availability','collection','administrative')),
  state TEXT NOT NULL CHECK(state IN ('pending','acknowledged','resolved','revoked')),
  revision INTEGER NOT NULL,
  consent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,appointment_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
CREATE INDEX assistant_handoff_inbox ON assistant_reception_handoffs(business_id,branch_id,state,expires_at);
UPDATE foundation_config SET value='59',version=59 WHERE key='schema_version';
