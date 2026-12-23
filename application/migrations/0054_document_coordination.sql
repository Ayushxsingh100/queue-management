CREATE TABLE visit_document_coordination (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  opaque_ref TEXT NOT NULL CHECK(length(opaque_ref)=36),
  category TEXT NOT NULL CHECK(category IN ('administrative','collection')),
  state TEXT NOT NULL CHECK(state IN ('expected','available','handed-off','withdrawn','rejected')),
  revision INTEGER NOT NULL CHECK(revision>0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,appointment_id,id),
  UNIQUE(business_id,opaque_ref),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TRIGGER visit_document_initial BEFORE INSERT ON visit_document_coordination
WHEN NEW.state<>'expected' OR NEW.revision<>1 OR NOT EXISTS(SELECT 1 FROM appointments a
  WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id AND a.branch_id=NEW.branch_id)
BEGIN SELECT RAISE(ABORT,'document_transition_invalid'); END;

CREATE TRIGGER visit_document_lifecycle BEFORE UPDATE ON visit_document_coordination
WHEN NEW.business_id<>OLD.business_id OR NEW.appointment_id<>OLD.appointment_id OR NEW.id<>OLD.id
  OR NEW.branch_id<>OLD.branch_id OR NEW.opaque_ref<>OLD.opaque_ref OR NEW.category<>OLD.category
  OR NEW.revision<>OLD.revision+1 OR NOT (
    (OLD.state='expected' AND NEW.state IN ('available','withdrawn','rejected'))
    OR (OLD.state='available' AND NEW.state IN ('handed-off','withdrawn','rejected')))
BEGIN SELECT RAISE(ABORT,'document_transition_invalid'); END;

CREATE TABLE visit_document_intents (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('requested','authorized','denied','revoked')),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,appointment_id,document_id,id),
  FOREIGN KEY(business_id,appointment_id,document_id)
    REFERENCES visit_document_coordination(business_id,appointment_id,id)
) STRICT;
CREATE UNIQUE INDEX visit_document_current_intent ON visit_document_intents(business_id,appointment_id,document_id,revision);
CREATE TRIGGER visit_document_intent_lifecycle BEFORE UPDATE ON visit_document_intents
WHEN NEW.business_id<>OLD.business_id OR NEW.appointment_id<>OLD.appointment_id OR NEW.document_id<>OLD.document_id
  OR NEW.id<>OLD.id OR NEW.revision<>OLD.revision OR NEW.expires_at<>OLD.expires_at
  OR NOT ((OLD.state='requested' AND NEW.state IN ('authorized','denied')) OR (OLD.state='authorized' AND NEW.state='revoked'))
BEGIN SELECT RAISE(ABORT,'document_intent_transition_invalid'); END;

CREATE TABLE visit_document_reminders (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,appointment_id,document_id,revision),
  FOREIGN KEY(business_id,appointment_id,document_id)
    REFERENCES visit_document_coordination(business_id,appointment_id,id)
) STRICT;

UPDATE foundation_config SET value='54',version=54 WHERE key='schema_version';
