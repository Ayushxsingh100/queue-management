ALTER TABLE operation_services ADD COLUMN queue_priority INTEGER NOT NULL DEFAULT 0 CHECK(queue_priority BETWEEN 0 AND 3);
UPDATE foundation_config SET value='36',version=36 WHERE key='schema_version';
