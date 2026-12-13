CREATE TABLE queue_waiting_displays (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  announcement TEXT NOT NULL CHECK(length(announcement) <= 200),
  instructions TEXT NOT NULL CHECK(length(instructions) <= 280),
  delay_minutes INTEGER CHECK(delay_minutes BETWEEN 1 AND 180),
  PRIMARY KEY(business_id,lane_id),
  FOREIGN KEY(business_id,lane_id) REFERENCES queue_lanes(business_id,id)
) STRICT;

-- The anonymous board reads only a bounded token projection for one civil day.
CREATE INDEX queue_waiting_display_upcoming ON queue_entries(business_id,lane_id,local_day,token)
  WHERE status='waiting';
CREATE INDEX queue_waiting_display_serving ON queue_entries(business_id,lane_id,local_day,token)
  WHERE status IN ('called','serving');

UPDATE foundation_config SET value='9',version=9 WHERE key='schema_version';
