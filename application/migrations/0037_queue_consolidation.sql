ALTER TABLE queue_entries ADD COLUMN origin_lane_id TEXT;
ALTER TABLE queue_entries ADD COLUMN origin_token INTEGER;
ALTER TABLE queue_entries ADD COLUMN display_token TEXT;

CREATE TRIGGER queue_entry_preserve_origin BEFORE UPDATE ON queue_entries
WHEN OLD.origin_lane_id IS NOT NULL AND (NEW.origin_lane_id IS NOT OLD.origin_lane_id OR NEW.origin_token IS NOT OLD.origin_token)
BEGIN
  SELECT RAISE(ABORT,'queue_origin_immutable');
END;

CREATE TABLE queue_consolidation_batches (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  source_lane_id TEXT NOT NULL,
  destination_lane_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  source_epoch TEXT NOT NULL,
  destination_epoch TEXT NOT NULL,
  moved_count INTEGER NOT NULL CHECK(moved_count >= 0),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,request_key),
  FOREIGN KEY(business_id,source_lane_id) REFERENCES queue_lanes(business_id,id),
  FOREIGN KEY(business_id,destination_lane_id) REFERENCES queue_lanes(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id),
  CHECK(source_lane_id <> destination_lane_id)
) STRICT;

CREATE TABLE queue_consolidation_entries (
  business_id TEXT NOT NULL,
  consolidation_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  source_lane_id TEXT NOT NULL,
  source_token INTEGER NOT NULL CHECK(source_token > 0),
  source_local_day TEXT NOT NULL,
  destination_lane_id TEXT NOT NULL,
  destination_token INTEGER NOT NULL CHECK(destination_token > 0),
  destination_local_day TEXT NOT NULL,
  display_token TEXT NOT NULL CHECK(length(display_token) BETWEEN 1 AND 40),
  PRIMARY KEY(business_id,consolidation_id,entry_id),
  FOREIGN KEY(business_id,consolidation_id) REFERENCES queue_consolidation_batches(business_id,id),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id)
) STRICT;

CREATE TRIGGER queue_consolidation_batches_no_update BEFORE UPDATE ON queue_consolidation_batches
BEGIN SELECT RAISE(ABORT,'queue_consolidation_immutable'); END;
CREATE TRIGGER queue_consolidation_batches_no_delete BEFORE DELETE ON queue_consolidation_batches
BEGIN SELECT RAISE(ABORT,'queue_consolidation_immutable'); END;
CREATE TRIGGER queue_consolidation_entries_no_update BEFORE UPDATE ON queue_consolidation_entries
BEGIN SELECT RAISE(ABORT,'queue_consolidation_immutable'); END;
CREATE TRIGGER queue_consolidation_entries_no_delete BEFORE DELETE ON queue_consolidation_entries
BEGIN SELECT RAISE(ABORT,'queue_consolidation_immutable'); END;

UPDATE foundation_config SET value='37',version=37 WHERE key='schema_version';
