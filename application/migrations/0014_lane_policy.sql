CREATE TABLE queue_lane_policies (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  arrival_minutes INTEGER NOT NULL CHECK(arrival_minutes BETWEEN 1 AND 90),
  early_minutes INTEGER NOT NULL CHECK(early_minutes BETWEEN 0 AND 90 AND early_minutes <= arrival_minutes),
  late_minutes INTEGER NOT NULL CHECK(late_minutes BETWEEN 0 AND 90 AND late_minutes <= arrival_minutes),
  fairness_minutes INTEGER NOT NULL CHECK(fairness_minutes BETWEEN 5 AND 240),
  burst_limit INTEGER NOT NULL CHECK(burst_limit BETWEEN 1 AND 10),
  PRIMARY KEY(business_id,lane_id),
  FOREIGN KEY(business_id,lane_id) REFERENCES queue_lanes(business_id,id)
) STRICT;

CREATE INDEX queue_completed_sample_by_lane ON queue_entries(business_id,lane_id,completed_at DESC)
  WHERE status='completed';

UPDATE foundation_config SET value='14',version=14 WHERE key='schema_version';
