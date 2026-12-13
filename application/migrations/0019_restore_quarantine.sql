CREATE TABLE restore_quarantine (
  id INTEGER PRIMARY KEY CHECK (id=1),
  restore_epoch TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL CHECK (length(snapshot_sha256)=64),
  quarantined_at INTEGER NOT NULL
) STRICT;

CREATE TRIGGER restore_quarantine_no_update BEFORE UPDATE ON restore_quarantine
BEGIN SELECT RAISE(ABORT,'restore_quarantine'); END;
CREATE TRIGGER restore_quarantine_no_delete BEFORE DELETE ON restore_quarantine
BEGIN SELECT RAISE(ABORT,'restore_quarantine'); END;

UPDATE foundation_config SET value='19', version=19 WHERE key='schema_version';
