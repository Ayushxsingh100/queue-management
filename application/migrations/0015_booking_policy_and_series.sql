CREATE TABLE booking_branch_policy (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  approval TEXT NOT NULL CHECK(approval IN ('manual','automatic')),
  cancellation_notice INTEGER NOT NULL CHECK(cancellation_notice BETWEEN 0 AND 10080),
  rescheduling_notice INTEGER NOT NULL CHECK(rescheduling_notice BETWEEN 0 AND 10080),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TABLE booking_series (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  rule TEXT NOT NULL CHECK(rule IN ('weekly','fortnightly','monthly')),
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,request_key),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TABLE booking_series_occurrences (
  business_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 4),
  PRIMARY KEY(business_id,series_id,ordinal),
  UNIQUE(business_id,appointment_id),
  FOREIGN KEY(business_id,series_id) REFERENCES booking_series(business_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

UPDATE foundation_config SET value='15',version=15 WHERE key='schema_version';
