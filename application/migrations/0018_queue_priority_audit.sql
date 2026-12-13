CREATE TABLE queue_priority_history (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  entry_version INTEGER NOT NULL CHECK(entry_version > 1),
  actor_id TEXT NOT NULL,
  previous_priority INTEGER NOT NULL CHECK(previous_priority BETWEEN 0 AND 100),
  priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 100),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 160),
  happened_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,entry_id,entry_version),
  FOREIGN KEY(business_id,lane_id) REFERENCES queue_lanes(business_id,id),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;

UPDATE foundation_config SET value='18',version=18 WHERE key='schema_version';
