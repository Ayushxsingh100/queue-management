CREATE TABLE appointment_job_policy (
  business_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  mark_no_show INTEGER NOT NULL CHECK(mark_no_show IN(0,1)),
  match_waitlist INTEGER NOT NULL CHECK(match_waitlist IN(0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE INDEX appointment_job_confirmed ON appointments(business_id,branch_id,starts_at,id) WHERE status='confirmed';
CREATE INDEX appointment_job_cancelled ON appointments(business_id,branch_id,starts_at,id) WHERE status='cancelled';

UPDATE foundation_config SET value='29',version=29 WHERE key='schema_version';
