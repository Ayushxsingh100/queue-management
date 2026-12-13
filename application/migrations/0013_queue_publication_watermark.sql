CREATE TABLE queue_publication_watermarks (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  sent_version INTEGER NOT NULL CHECK(sent_version > 0),
  acknowledged_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,lane_id),
  FOREIGN KEY(business_id,lane_id) REFERENCES queue_lanes(business_id,id)
) STRICT;

UPDATE foundation_config SET value='13',version=13 WHERE key='schema_version';
