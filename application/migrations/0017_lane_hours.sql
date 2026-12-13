ALTER TABLE queue_lane_policies ADD COLUMN weekly_hours TEXT CHECK(weekly_hours IS NULL OR
  (json_valid(weekly_hours) AND json_type(weekly_hours)='array'));

UPDATE foundation_config SET value='17',version=17 WHERE key='schema_version';
