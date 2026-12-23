CREATE TABLE appointment_followup_instructions (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  appointment_revision INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('draft','authorized','accepted','declined','revoked')),
  revision INTEGER NOT NULL CHECK(revision>0),
  actor_id TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY(business_id,appointment_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TABLE appointment_review_choices (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  opted_out INTEGER NOT NULL CHECK(opted_out IN (0,1)),
  acted_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,appointment_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

CREATE TABLE branch_review_policy (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TABLE appointment_followup_receipts (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  instruction_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,appointment_id,instruction_id,revision),
  FOREIGN KEY(business_id,appointment_id,instruction_id)
    REFERENCES appointment_followup_instructions(business_id,appointment_id,id)
) STRICT;

UPDATE foundation_config SET value='57',version=57 WHERE key='schema_version';
