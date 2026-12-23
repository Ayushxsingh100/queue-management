ALTER TABLE visit_document_reminders ADD COLUMN actor_id TEXT REFERENCES users(id);
ALTER TABLE visit_document_reminders ADD COLUMN consent_at INTEGER;
ALTER TABLE visit_document_reminders ADD COLUMN credential_generation INTEGER;
ALTER TABLE visit_document_reminders ADD COLUMN security_generation INTEGER;
CREATE INDEX visit_document_reminder_dispatch ON visit_document_reminders(business_id,recorded_at,appointment_id,document_id)
  WHERE actor_id IS NOT NULL;
CREATE TABLE visit_document_reminder_deliveries (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,appointment_id,document_id,revision),
  FOREIGN KEY(business_id,appointment_id,document_id,revision)
    REFERENCES visit_document_reminders(business_id,appointment_id,document_id,revision)
) STRICT;
UPDATE foundation_config SET value='64',version=64 WHERE key='schema_version';
