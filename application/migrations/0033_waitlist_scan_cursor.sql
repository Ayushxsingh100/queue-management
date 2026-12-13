CREATE TABLE waitlist_scan_cursor (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  appointment_id TEXT NOT NULL,
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

UPDATE foundation_config SET value='33',version=33 WHERE key='schema_version';
